package tsnetbridge

import (
	"bufio"
	"context"
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"crypto/tls"
	"crypto/x509"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"
)

const (
	tlsProxyHeaderToken      = "X-Starhive-Proxy-Token"
	tlsProxyHeaderTarget     = "X-Starhive-Target"
	tlsProxyHeaderSpkiPin    = "X-Starhive-Spki-Pin"
	tlsProxyHeaderRoute      = "X-Starhive-Route"
	tlsProxyHeaderTimeoutMs  = "X-Starhive-Timeout-Ms"
	tlsProxyHeaderServerName = "X-Starhive-Server-Name"

	tlsProxyErrorCodeHeader   = "X-Starhive-Proxy-Error-Code"
	tlsProxyErrorDetailHeader = "X-Starhive-Proxy-Error-Detail"

	tlsProxyRouteDirect = "direct"
	tlsProxyRouteTsnet  = "tsnet"

	tlsProxyDefaultTimeoutMs = 15000
	tlsProxyMinTimeoutMs     = 1000
	tlsProxyMaxTimeoutMs     = 30000
	tlsProxyMaxTransports    = 32

	tlsProxyErrSpkiPinMismatch = "SPKI_PIN_MISMATCH"
	tlsProxyErrCertExpired     = "CERT_EXPIRED"
	tlsProxyErrTlsHandshake    = "TLS_HANDSHAKE_FAILED"
	tlsProxyErrTsnetNotRunning = "TSNET_NOT_RUNNING"
	tlsProxyErrDialTimeout     = "DIAL_TIMEOUT"
	tlsProxyErrDialRefused     = "DIAL_REFUSED"
	tlsProxyErrDialFailed      = "DIAL_FAILED"
)

var (
	tlsProxyInternalHeaders = []string{
		tlsProxyHeaderToken,
		tlsProxyHeaderTarget,
		tlsProxyHeaderSpkiPin,
		tlsProxyHeaderRoute,
		tlsProxyHeaderTimeoutMs,
		tlsProxyHeaderServerName,
	}

	hopByHopHeaders = map[string]struct{}{
		"Connection":          {},
		"Keep-Alive":          {},
		"Proxy-Authenticate":  {},
		"Proxy-Authorization": {},
		"Te":                  {},
		"Trailer":             {},
		"Transfer-Encoding":   {},
		"Upgrade":             {},
	}

	headerValueSanitizer = strings.NewReplacer("\r", " ", "\n", " ")
)

type tlsProxyInfo struct {
	Host  string `json:"host"`
	Port  int    `json:"port"`
	Token string `json:"token"`
}

type tlsProxyClassifiedError struct {
	code   string
	detail string
	cause  error
}

func (e *tlsProxyClassifiedError) Error() string {
	return e.detail
}

func (e *tlsProxyClassifiedError) Unwrap() error {
	return e.cause
}

// tlsProxy exposes an authenticated loopback-only (127.0.0.1:0) TLS terminating proxy
// backed by Go's native crypto/tls (full Ed25519/ECDSA/RSA support) with strict SPKI pinning.
// Its lifecycle is independent of tsnet.Server so LAN/direct connections work before tsnet starts.
type tlsProxy struct {
	listener          net.Listener
	server            *http.Server
	token             string
	tsnetDialProvider func() dialFunc
	directDialer      *net.Dialer

	mu             sync.Mutex
	closed         bool
	transports     map[string]*http.Transport
	transportOrder []string
}

func startTlsProxy(tsnetDialProvider func() dialFunc) (*tlsProxy, error) {
	var rawToken [32]byte
	if _, err := rand.Read(rawToken[:]); err != nil {
		return nil, fmt.Errorf("failed to generate tls proxy token: %w", err)
	}
	ln, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		return nil, fmt.Errorf("failed to listen for tls proxy on loopback: %w", err)
	}

	p := &tlsProxy{
		listener:          ln,
		token:             hex.EncodeToString(rawToken[:]),
		tsnetDialProvider: tsnetDialProvider,
		directDialer:      &net.Dialer{KeepAlive: 30 * time.Second},
		transports:        make(map[string]*http.Transport),
	}
	p.server = &http.Server{
		Handler:           p,
		ReadHeaderTimeout: 10 * time.Second,
	}
	go func() {
		_ = p.server.Serve(ln)
	}()
	return p, nil
}

func (p *tlsProxy) info() tlsProxyInfo {
	host := "127.0.0.1"
	port := 0
	if tcpAddr, ok := p.listener.Addr().(*net.TCPAddr); ok {
		host = tcpAddr.IP.String()
		port = tcpAddr.Port
	}
	return tlsProxyInfo{
		Host:  host,
		Port:  port,
		Token: p.token,
	}
}

func (p *tlsProxy) closeIdleConnections() {
	p.mu.Lock()
	defer p.mu.Unlock()
	for _, tr := range p.transports {
		tr.CloseIdleConnections()
	}
}

func (p *tlsProxy) close() error {
	p.mu.Lock()
	if p.closed {
		p.mu.Unlock()
		return nil
	}
	p.closed = true
	for _, tr := range p.transports {
		tr.CloseIdleConnections()
	}
	p.transports = make(map[string]*http.Transport)
	p.transportOrder = nil
	srv := p.server
	p.mu.Unlock()

	if srv != nil {
		return srv.Close()
	}
	return nil
}

func (p *tlsProxy) verifyToken(candidate string) bool {
	if candidate == "" {
		return false
	}
	return subtle.ConstantTimeCompare([]byte(candidate), []byte(p.token)) == 1
}

type parsedProxyRequest struct {
	target     string
	serverName string
	spkiPin    string
	route      string
	timeout    time.Duration
}

func parseTlsProxyRequestHeaders(h http.Header) (parsedProxyRequest, error) {
	target := strings.TrimSpace(h.Get(tlsProxyHeaderTarget))
	host, portStr, err := net.SplitHostPort(target)
	if err != nil || strings.TrimSpace(host) == "" {
		return parsedProxyRequest{}, errors.New("invalid or missing X-Starhive-Target (expected host:port)")
	}
	port, err := strconv.Atoi(portStr)
	if err != nil || port < 1 || port > 65535 {
		return parsedProxyRequest{}, errors.New("invalid X-Starhive-Target port")
	}

	spkiPin := strings.TrimSpace(h.Get(tlsProxyHeaderSpkiPin))
	if _, err := parseSPKIPin(spkiPin); err != nil {
		return parsedProxyRequest{}, errors.New("invalid or missing X-Starhive-Spki-Pin")
	}

	route := strings.ToLower(strings.TrimSpace(h.Get(tlsProxyHeaderRoute)))
	if route == "" {
		route = tlsProxyRouteDirect
	}
	if route != tlsProxyRouteDirect && route != tlsProxyRouteTsnet {
		return parsedProxyRequest{}, fmt.Errorf("unsupported X-Starhive-Route %q", route)
	}

	timeoutMs := tlsProxyDefaultTimeoutMs
	if rawTimeout := strings.TrimSpace(h.Get(tlsProxyHeaderTimeoutMs)); rawTimeout != "" {
		parsed, err := strconv.Atoi(rawTimeout)
		if err != nil {
			return parsedProxyRequest{}, errors.New("invalid X-Starhive-Timeout-Ms")
		}
		if parsed < tlsProxyMinTimeoutMs {
			parsed = tlsProxyMinTimeoutMs
		} else if parsed > tlsProxyMaxTimeoutMs {
			parsed = tlsProxyMaxTimeoutMs
		}
		timeoutMs = parsed
	}

	serverName := strings.TrimSpace(h.Get(tlsProxyHeaderServerName))
	if serverName == "" {
		serverName = host
	}

	return parsedProxyRequest{
		target:     target,
		serverName: serverName,
		spkiPin:    spkiPin,
		route:      route,
		timeout:    time.Duration(timeoutMs) * time.Millisecond,
	}, nil
}

func buildTlsProxyTLSConfig(serverName, expectedPin string) (*tls.Config, error) {
	expectedSPKI, err := parseSPKIPin(expectedPin)
	if err != nil {
		return nil, err
	}
	// Bypass only default system-CA chain checks so VerifyPeerCertificate enforces
	// strict leaf certificate validity and constant-time SPKI pin matching across
	// Ed25519, ECDSA, and RSA certificates.
	cfg := &tls.Config{
		MinVersion: tls.VersionTLS12,
		ServerName: serverName,
		RootCAs:    x509.NewCertPool(),
		VerifyPeerCertificate: func(rawCerts [][]byte, _ [][]*x509.Certificate) error {
			if len(rawCerts) == 0 {
				return &tlsProxyClassifiedError{
					code:   tlsProxyErrTlsHandshake,
					detail: "server presented no TLS certificates",
				}
			}
			leaf, parseErr := x509.ParseCertificate(rawCerts[0])
			if parseErr != nil {
				return &tlsProxyClassifiedError{
					code:   tlsProxyErrTlsHandshake,
					detail: fmt.Sprintf("failed to parse server certificate: %v", parseErr),
					cause:  parseErr,
				}
			}
			now := time.Now()
			if now.Before(leaf.NotBefore) || now.After(leaf.NotAfter) {
				return &tlsProxyClassifiedError{
					code: tlsProxyErrCertExpired,
					detail: fmt.Sprintf(
						"server certificate expired or not yet valid (notBefore=%s notAfter=%s)",
						leaf.NotBefore.UTC().Format(time.RFC3339),
						leaf.NotAfter.UTC().Format(time.RFC3339),
					),
				}
			}
			actual := sha256.Sum256(leaf.RawSubjectPublicKeyInfo)
			if subtle.ConstantTimeCompare(actual[:], expectedSPKI) != 1 {
				return &tlsProxyClassifiedError{
					code:   tlsProxyErrSpkiPinMismatch,
					detail: "server certificate SPKI pin mismatch",
				}
			}
			return nil
		},
	}
	cfg.InsecureSkipVerify = true
	return cfg, nil
}

func (p *tlsProxy) dialUpstreamTCP(ctx context.Context, route, target string) (net.Conn, error) {
	if route == tlsProxyRouteTsnet {
		var dial dialFunc
		if p.tsnetDialProvider != nil {
			dial = p.tsnetDialProvider()
		}
		if dial == nil {
			return nil, &tlsProxyClassifiedError{
				code:   tlsProxyErrTsnetNotRunning,
				detail: "embedded tsnet engine is not running",
			}
		}
		return dial(ctx, "tcp", target)
	}
	return p.directDialer.DialContext(ctx, "tcp", target)
}

func (p *tlsProxy) getOrCreateTransport(parsed parsedProxyRequest) (*http.Transport, error) {
	key := parsed.route + "|" + parsed.target + "|" + parsed.serverName + "|" + parsed.spkiPin

	p.mu.Lock()
	defer p.mu.Unlock()
	if p.closed {
		return nil, errors.New("tls proxy is closed")
	}
	if tr, ok := p.transports[key]; ok {
		return tr, nil
	}

	tlsCfg, err := buildTlsProxyTLSConfig(parsed.serverName, parsed.spkiPin)
	if err != nil {
		return nil, err
	}

	if len(p.transportOrder) >= tlsProxyMaxTransports {
		oldestKey := p.transportOrder[0]
		p.transportOrder = p.transportOrder[1:]
		if oldTr, ok := p.transports[oldestKey]; ok {
			oldTr.CloseIdleConnections()
			delete(p.transports, oldestKey)
		}
	}

	route := parsed.route
	target := parsed.target
	tr := &http.Transport{
		TLSClientConfig:     tlsCfg,
		DisableCompression:  true,
		MaxIdleConns:        8,
		MaxIdleConnsPerHost: 4,
		IdleConnTimeout:     60 * time.Second,
		TLSHandshakeTimeout: 15 * time.Second,
		DialContext: func(dialCtx context.Context, _, _ string) (net.Conn, error) {
			return p.dialUpstreamTCP(dialCtx, route, target)
		},
	}
	p.transports[key] = tr
	p.transportOrder = append(p.transportOrder, key)
	return tr, nil
}

func (p *tlsProxy) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	if !p.verifyToken(strings.TrimSpace(r.Header.Get(tlsProxyHeaderToken))) {
		http.Error(w, "forbidden", http.StatusForbidden)
		return
	}

	parsed, err := parseTlsProxyRequestHeaders(r.Header)
	if err != nil {
		http.Error(w, err.Error(), http.StatusBadRequest)
		return
	}

	if isWebSocketUpgrade(r) {
		p.handleWebSocket(w, r, parsed)
		return
	}
	p.handleHTTP(w, r, parsed)
}

func (p *tlsProxy) handleHTTP(w http.ResponseWriter, r *http.Request, parsed parsedProxyRequest) {
	tr, err := p.getOrCreateTransport(parsed)
	if err != nil {
		writeTlsProxyError(w, err)
		return
	}

	reqCtx, cancel := context.WithTimeout(r.Context(), parsed.timeout)
	defer cancel()

	outReq := r.Clone(reqCtx)
	outReq.RequestURI = ""
	outReq.URL.Scheme = "https"
	outReq.URL.Host = parsed.target
	outReq.Host = resolveUpstreamHostHeader(parsed)
	stripInternalProxyHeaders(outReq.Header)
	stripHopByHopHeaders(outReq.Header)

	resp, err := tr.RoundTrip(outReq)
	if err != nil {
		writeTlsProxyError(w, err)
		return
	}
	defer resp.Body.Close()

	copyResponseHeaders(w.Header(), resp.Header)
	w.WriteHeader(resp.StatusCode)
	_, _ = io.Copy(w, resp.Body)
}

func (p *tlsProxy) handleWebSocket(w http.ResponseWriter, r *http.Request, parsed parsedProxyRequest) {
	tlsCfg, err := buildTlsProxyTLSConfig(parsed.serverName, parsed.spkiPin)
	if err != nil {
		writeTlsProxyError(w, err)
		return
	}

	dialCtx, cancel := context.WithTimeout(r.Context(), parsed.timeout)
	rawConn, err := p.dialUpstreamTCP(dialCtx, parsed.route, parsed.target)
	if err != nil {
		cancel()
		writeTlsProxyError(w, err)
		return
	}

	tlsConn := tls.Client(rawConn, tlsCfg)
	if err := tlsConn.HandshakeContext(dialCtx); err != nil {
		cancel()
		_ = tlsConn.Close()
		writeTlsProxyError(w, err)
		return
	}
	cancel()

	upReq := r.Clone(context.Background())
	upReq.RequestURI = ""
	upReq.URL.Scheme = "https"
	upReq.URL.Host = parsed.target
	upReq.Host = resolveUpstreamHostHeader(parsed)
	stripInternalProxyHeaders(upReq.Header)

	_ = tlsConn.SetDeadline(time.Now().Add(parsed.timeout))
	if err := upReq.Write(tlsConn); err != nil {
		_ = tlsConn.Close()
		writeTlsProxyError(w, err)
		return
	}

	upBr := bufio.NewReader(tlsConn)
	upResp, err := http.ReadResponse(upBr, upReq)
	if err != nil {
		_ = tlsConn.Close()
		writeTlsProxyError(w, err)
		return
	}
	_ = tlsConn.SetDeadline(time.Time{})

	if upResp.StatusCode != http.StatusSwitchingProtocols {
		defer upResp.Body.Close()
		copyResponseHeaders(w.Header(), upResp.Header)
		w.WriteHeader(upResp.StatusCode)
		_, _ = io.Copy(w, upResp.Body)
		_ = tlsConn.Close()
		return
	}

	hj, ok := w.(http.Hijacker)
	if !ok {
		_ = tlsConn.Close()
		writeTlsProxyError(w, errors.New("response writer does not support hijack"))
		return
	}
	clientConn, clientRW, err := hj.Hijack()
	if err != nil {
		_ = tlsConn.Close()
		return
	}
	defer clientConn.Close()
	defer tlsConn.Close()

	// Forward the exact 101 Switching Protocols response status line and headers.
	var statusBuf strings.Builder
	statusBuf.WriteString("HTTP/1.1 101 Switching Protocols\r\n")
	if err := upResp.Header.Write(&statusBuf); err != nil {
		return
	}
	statusBuf.WriteString("\r\n")
	if _, err := io.WriteString(clientConn, statusBuf.String()); err != nil {
		return
	}

	done := make(chan struct{}, 2)
	go func() {
		_, _ = io.Copy(tlsConn, clientRW)
		_ = tlsConn.CloseWrite()
		done <- struct{}{}
	}()
	go func() {
		_, _ = io.Copy(clientConn, upBr)
		if cw, ok := clientConn.(interface{ CloseWrite() error }); ok {
			_ = cw.CloseWrite()
		}
		done <- struct{}{}
	}()
	<-done
	_ = clientConn.Close()
	_ = tlsConn.Close()
	<-done
}

func resolveUpstreamHostHeader(parsed parsedProxyRequest) string {
	// If the caller explicitly provided a non-IP ServerName (e.g. controlHost while dialing controlIp),
	// preserve it as the upstream Host header when the incoming Host is loopback.
	if parsed.serverName != "" {
		targetHost, _, _ := net.SplitHostPort(parsed.target)
		if parsed.serverName != targetHost {
			return parsed.serverName
		}
	}
	return parsed.target
}

func stripInternalProxyHeaders(h http.Header) {
	for _, key := range tlsProxyInternalHeaders {
		h.Del(key)
	}
}

func stripHopByHopHeaders(h http.Header) {
	if connHdr := h.Get("Connection"); connHdr != "" {
		for _, field := range strings.Split(connHdr, ",") {
			if trimmed := strings.TrimSpace(field); trimmed != "" {
				h.Del(trimmed)
			}
		}
	}
	for k := range hopByHopHeaders {
		h.Del(k)
	}
}

func copyResponseHeaders(dst, src http.Header) {
	for k, vals := range src {
		if _, isHop := hopByHopHeaders[http.CanonicalHeaderKey(k)]; isHop {
			continue
		}
		for _, v := range vals {
			dst.Add(k, v)
		}
	}
}

func isWebSocketUpgrade(r *http.Request) bool {
	return headerContainsToken(r.Header, "Upgrade", "websocket") &&
		headerContainsToken(r.Header, "Connection", "upgrade")
}

func headerContainsToken(h http.Header, name, token string) bool {
	for _, v := range h.Values(name) {
		for _, part := range strings.Split(v, ",") {
			if strings.EqualFold(strings.TrimSpace(part), token) {
				return true
			}
		}
	}
	return false
}

func classifyTlsProxyError(err error) (string, string) {
	if err == nil {
		return tlsProxyErrDialFailed, "unknown proxy error"
	}

	var classified *tlsProxyClassifiedError
	if errors.As(err, &classified) {
		return classified.code, sanitizeHeaderDetail(classified.detail)
	}

	if errors.Is(err, context.DeadlineExceeded) {
		return tlsProxyErrDialTimeout, sanitizeHeaderDetail(err.Error())
	}
	var netErr net.Error
	if errors.As(err, &netErr) && netErr.Timeout() {
		return tlsProxyErrDialTimeout, sanitizeHeaderDetail(err.Error())
	}

	if errors.Is(err, syscall.ECONNREFUSED) {
		return tlsProxyErrDialRefused, sanitizeHeaderDetail(err.Error())
	}

	var alertErr tls.AlertError
	var recordErr tls.RecordHeaderError
	var certInvalidErr x509.CertificateInvalidError
	var unknownAuthErr x509.UnknownAuthorityError
	if errors.As(err, &alertErr) ||
		errors.As(err, &recordErr) ||
		errors.As(err, &certInvalidErr) ||
		errors.As(err, &unknownAuthErr) {
		return tlsProxyErrTlsHandshake, sanitizeHeaderDetail(err.Error())
	}

	lower := strings.ToLower(err.Error())
	switch {
	case strings.Contains(lower, "connection refused"):
		return tlsProxyErrDialRefused, sanitizeHeaderDetail(err.Error())
	case strings.Contains(lower, "i/o timeout") || strings.Contains(lower, "deadline exceeded"):
		return tlsProxyErrDialTimeout, sanitizeHeaderDetail(err.Error())
	case strings.Contains(lower, "tls:") ||
		strings.Contains(lower, "x509:") ||
		strings.Contains(lower, "handshake") ||
		strings.Contains(lower, "remote error:"):
		return tlsProxyErrTlsHandshake, sanitizeHeaderDetail(err.Error())
	default:
		return tlsProxyErrDialFailed, sanitizeHeaderDetail(err.Error())
	}
}

func sanitizeHeaderDetail(raw string) string {
	clean := headerValueSanitizer.Replace(sanitizeLogText(raw))
	if len(clean) > 240 {
		clean = clean[:240]
	}
	return strings.TrimSpace(clean)
}

func writeTlsProxyError(w http.ResponseWriter, err error) {
	code, detail := classifyTlsProxyError(err)
	logError("tls_proxy_error", fmt.Sprintf("code=%s detail=%s", code, detail))
	w.Header().Set(tlsProxyErrorCodeHeader, code)
	if detail != "" {
		w.Header().Set(tlsProxyErrorDetailHeader, detail)
	}
	w.Header().Set("Content-Type", "text/plain; charset=utf-8")
	w.WriteHeader(http.StatusBadGateway)
	_, _ = io.WriteString(w, code)
	if detail != "" {
		_, _ = io.WriteString(w, ": "+detail)
	}
}
