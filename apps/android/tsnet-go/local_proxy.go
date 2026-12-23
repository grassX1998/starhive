package tsnetbridge

import (
	"bufio"
	"context"
	"crypto/rand"
	"crypto/subtle"
	"encoding/base64"
	"encoding/binary"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"strconv"
	"strings"
	"sync"
	"time"
)

const (
	proxyUsername         = "starhive"
	proxyHandshakeTimeout = 10 * time.Second
	proxyDialTimeout      = 20 * time.Second
)

// DialFunc matches tsnet.Server.Dial.
type DialFunc func(ctx context.Context, network, addr string) (net.Conn, error)

// LocalProxy exposes an authenticated loopback-only HTTP CONNECT + SOCKS5 proxy
// on 127.0.0.1:0 that forwards TCP tunnels through tsnet.Server.Dial.
type LocalProxy struct {
	listener net.Listener
	user     string
	password string
	dial     DialFunc

	ctx    context.Context
	cancel context.CancelFunc

	mu       sync.Mutex
	closed   bool
	conns    map[net.Conn]struct{}
	wg       sync.WaitGroup
}

// StartLocalProxy binds 127.0.0.1:0 with a fresh random one-time credential.
func StartLocalProxy(dial DialFunc) (*LocalProxy, error) {
	if dial == nil {
		return nil, errors.New("proxy dial function is required")
	}
	var secret [24]byte
	if _, err := rand.Read(secret[:]); err != nil {
		return nil, fmt.Errorf("failed to generate proxy credential: %w", err)
	}
	ln, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		return nil, fmt.Errorf("failed to listen on loopback: %w", err)
	}

	ctx, cancel := context.WithCancel(context.Background())
	p := &LocalProxy{
		listener: ln,
		user:     proxyUsername,
		password: hex.EncodeToString(secret[:]),
		dial:     dial,
		ctx:      ctx,
		cancel:   cancel,
		conns:    make(map[net.Conn]struct{}),
	}
	p.wg.Add(1)
	go p.acceptLoop()
	return p, nil
}

// Addr returns host and port of the loopback listener.
func (p *LocalProxy) Addr() (string, int) {
	tcpAddr, ok := p.listener.Addr().(*net.TCPAddr)
	if !ok {
		return "127.0.0.1", 0
	}
	return tcpAddr.IP.String(), tcpAddr.Port
}

// Credentials returns the generated username and password.
func (p *LocalProxy) Credentials() (string, string) {
	return p.user, p.password
}

// Close stops accepting new connections, closes active tunnels, and waits for workers to exit.
func (p *LocalProxy) Close() error {
	p.mu.Lock()
	if p.closed {
		p.mu.Unlock()
		return nil
	}
	p.closed = true
	p.cancel()
	err := p.listener.Close()
	for c := range p.conns {
		_ = c.Close()
	}
	p.mu.Unlock()

	p.wg.Wait()
	return err
}

func (p *LocalProxy) trackConn(c net.Conn) bool {
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.closed {
		return false
	}
	p.conns[c] = struct{}{}
	return true
}

func (p *LocalProxy) untrackConn(c net.Conn) {
	p.mu.Lock()
	delete(p.conns, c)
	p.mu.Unlock()
}

func (p *LocalProxy) acceptLoop() {
	defer p.wg.Done()
	for {
		conn, err := p.listener.Accept()
		if err != nil {
			return
		}
		if !p.trackConn(conn) {
			_ = conn.Close()
			return
		}
		p.wg.Add(1)
		go func(c net.Conn) {
			defer p.wg.Done()
			defer p.untrackConn(c)
			defer c.Close()
			p.handleClient(c)
		}(conn)
	}
}

func (p *LocalProxy) verifyCredentials(user, pass string) bool {
	uOK := subtle.ConstantTimeCompare([]byte(user), []byte(p.user)) == 1
	pOK := subtle.ConstantTimeCompare([]byte(pass), []byte(p.password)) == 1
	return uOK && pOK
}

func (p *LocalProxy) handleClient(client net.Conn) {
	_ = client.SetDeadline(time.Now().Add(proxyHandshakeTimeout))
	br := bufio.NewReader(client)
	first, err := br.Peek(1)
	if err != nil {
		return
	}
	if first[0] == 0x05 {
		p.handleSOCKS5(client, br)
		return
	}
	p.handleHTTPConnect(client, br)
}

func (p *LocalProxy) handleHTTPConnect(client net.Conn, br *bufio.Reader) {
	req, err := http.ReadRequest(br)
	if err != nil {
		_, _ = io.WriteString(client, "HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n")
		return
	}
	defer req.Body.Close()

	if req.Method != http.MethodConnect {
		_, _ = io.WriteString(client, "HTTP/1.1 405 Method Not Allowed\r\nConnection: close\r\n\r\n")
		return
	}

	user, pass, ok := parseProxyBasicAuth(req.Header.Get("Proxy-Authorization"))
	if !ok || !p.verifyCredentials(user, pass) {
		_, _ = io.WriteString(client, "HTTP/1.1 407 Proxy Authentication Required\r\nProxy-Authenticate: Basic realm=\"starhive-tsnet\"\r\nConnection: close\r\n\r\n")
		return
	}

	target := strings.TrimSpace(req.Host)
	if _, _, err := net.SplitHostPort(target); err != nil {
		_, _ = io.WriteString(client, "HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n")
		return
	}

	dialCtx, cancel := context.WithTimeout(p.ctx, proxyDialTimeout)
	upstream, err := p.dial(dialCtx, "tcp", target)
	cancel()
	if err != nil {
		_, _ = io.WriteString(client, "HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n")
		return
	}
	if !p.trackConn(upstream) {
		_ = upstream.Close()
		return
	}
	defer p.untrackConn(upstream)
	defer upstream.Close()

	_ = client.SetDeadline(time.Time{})
	if _, err := io.WriteString(client, "HTTP/1.1 200 Connection Established\r\n\r\n"); err != nil {
		return
	}

	p.pipeBidirectional(client, br, upstream)
}

func (p *LocalProxy) handleSOCKS5(client net.Conn, br *bufio.Reader) {
	// 1. Greeting: VER(1) NMETHODS(1) METHODS(1..255)
	header := make([]byte, 2)
	if _, err := io.ReadFull(br, header); err != nil || header[0] != 0x05 {
		return
	}
	methods := make([]byte, int(header[1]))
	if _, err := io.ReadFull(br, methods); err != nil {
		return
	}
	supportsUserPass := false
	for _, m := range methods {
		if m == 0x02 {
			supportsUserPass = true
			break
		}
	}
	if !supportsUserPass {
		_, _ = client.Write([]byte{0x05, 0xFF})
		return
	}
	if _, err := client.Write([]byte{0x05, 0x02}); err != nil {
		return
	}

	// 2. RFC 1929 Username/Password subnegotiation
	authVer, err := br.ReadByte()
	if err != nil || authVer != 0x01 {
		_, _ = client.Write([]byte{0x01, 0x01})
		return
	}
	uLen, err := br.ReadByte()
	if err != nil {
		return
	}
	uBuf := make([]byte, int(uLen))
	if _, err := io.ReadFull(br, uBuf); err != nil {
		return
	}
	pLen, err := br.ReadByte()
	if err != nil {
		return
	}
	pBuf := make([]byte, int(pLen))
	if _, err := io.ReadFull(br, pBuf); err != nil {
		return
	}
	if !p.verifyCredentials(string(uBuf), string(pBuf)) {
		_, _ = client.Write([]byte{0x01, 0x01})
		return
	}
	if _, err := client.Write([]byte{0x01, 0x00}); err != nil {
		return
	}

	// 3. Request: VER(1) CMD(1) RSV(1) ATYP(1) DST.ADDR DST.PORT(2)
	reqHead := make([]byte, 4)
	if _, err := io.ReadFull(br, reqHead); err != nil || reqHead[0] != 0x05 {
		return
	}
	if reqHead[1] != 0x01 { // CONNECT only
		_, _ = client.Write([]byte{0x05, 0x07, 0x00, 0x01, 0, 0, 0, 0, 0, 0})
		return
	}

	var host string
	switch reqHead[3] {
	case 0x01: // IPv4
		addr := make([]byte, 4)
		if _, err := io.ReadFull(br, addr); err != nil {
			return
		}
		host = net.IP(addr).String()
	case 0x03: // Domain
		dLen, err := br.ReadByte()
		if err != nil {
			return
		}
		domain := make([]byte, int(dLen))
		if _, err := io.ReadFull(br, domain); err != nil {
			return
		}
		host = string(domain)
	case 0x04: // IPv6
		addr := make([]byte, 16)
		if _, err := io.ReadFull(br, addr); err != nil {
			return
		}
		host = net.IP(addr).String()
	default:
		_, _ = client.Write([]byte{0x05, 0x08, 0x00, 0x01, 0, 0, 0, 0, 0, 0})
		return
	}

	portBuf := make([]byte, 2)
	if _, err := io.ReadFull(br, portBuf); err != nil {
		return
	}
	port := int(binary.BigEndian.Uint16(portBuf))
	target := net.JoinHostPort(host, strconv.Itoa(port))

	dialCtx, cancel := context.WithTimeout(p.ctx, proxyDialTimeout)
	upstream, err := p.dial(dialCtx, "tcp", target)
	cancel()
	if err != nil {
		_, _ = client.Write([]byte{0x05, 0x05, 0x00, 0x01, 0, 0, 0, 0, 0, 0})
		return
	}
	if !p.trackConn(upstream) {
		_ = upstream.Close()
		return
	}
	defer p.untrackConn(upstream)
	defer upstream.Close()

	_ = client.SetDeadline(time.Time{})
	if _, err := client.Write([]byte{0x05, 0x00, 0x00, 0x01, 0, 0, 0, 0, 0, 0}); err != nil {
		return
	}

	p.pipeBidirectional(client, br, upstream)
}

func (p *LocalProxy) pipeBidirectional(client net.Conn, clientReader io.Reader, upstream net.Conn) {
	done := make(chan struct{}, 2)
	go func() {
		_, _ = io.Copy(upstream, clientReader)
		if cw, ok := upstream.(interface{ CloseWrite() error }); ok {
			_ = cw.CloseWrite()
		}
		done <- struct{}{}
	}()
	go func() {
		_, _ = io.Copy(client, upstream)
		if cw, ok := client.(interface{ CloseWrite() error }); ok {
			_ = cw.CloseWrite()
		}
		done <- struct{}{}
	}()
	<-done
}

func parseProxyBasicAuth(header string) (string, string, bool) {
	const prefix = "Basic "
	if len(header) <= len(prefix) || !strings.EqualFold(header[:len(prefix)], prefix) {
		return "", "", false
	}
	decoded, err := base64.StdEncoding.DecodeString(strings.TrimSpace(header[len(prefix):]))
	if err != nil {
		return "", "", false
	}
	raw := string(decoded)
	idx := strings.IndexByte(raw, ':')
	if idx < 0 {
		return "", "", false
	}
	return raw[:idx], raw[idx+1:], true
}
