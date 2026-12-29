package tsnetbridge

import (
	"context"
	"encoding/binary"
	"errors"
	"fmt"
	"io"
	"net"
	"net/netip"
	"strings"
	"sync"
	"time"

	"tailscale.com/net/dnscache"
)

const (
	dnsTypeA    = 1
	dnsTypeAAAA = 28
	dnsClassIN  = 1
)

// controlHostResolver maps private control plane hostnames (e.g. control.hive.internal)
// directly to their configured IP without modifying /etc/hosts, while forwarding all
// other hostnames to the OS/system resolver.
type controlHostResolver struct {
	mu             sync.RWMutex
	hosts          map[string][]netip.Addr
	fallbackLookup func(ctx context.Context, host string) ([]netip.Addr, error)
}

var (
	globalControlResolver = newControlHostResolver(nil)
	installResolverOnce   sync.Once
)

// newControlHostResolver constructs a resolver with an optional fallback lookup func.
func newControlHostResolver(fallback func(ctx context.Context, host string) ([]netip.Addr, error)) *controlHostResolver {
	if fallback == nil {
		sysResolver := &net.Resolver{PreferGo: false}
		fallback = func(ctx context.Context, host string) ([]netip.Addr, error) {
			addrs, err := sysResolver.LookupIPAddr(ctx, host)
			if err != nil {
				return nil, err
			}
			out := make([]netip.Addr, 0, len(addrs))
			for _, a := range addrs {
				if ip, ok := netip.AddrFromSlice(a.IP); ok {
					out = append(out, ip.Unmap())
				}
			}
			return out, nil
		}
	}
	return &controlHostResolver{
		hosts:          make(map[string][]netip.Addr),
		fallbackLookup: fallback,
	}
}

func normalizeHostname(host string) string {
	return strings.ToLower(strings.TrimSpace(strings.TrimSuffix(host, ".")))
}

// setHost registers or updates a static hostname -> IP mapping.
func (r *controlHostResolver) setHost(host string, ip netip.Addr) error {
	h := normalizeHostname(host)
	if h == "" {
		return errors.New("hostname cannot be empty")
	}
	if !ip.IsValid() {
		return errors.New("ip address is invalid")
	}
	r.mu.Lock()
	r.hosts[h] = []netip.Addr{ip.Unmap()}
	r.mu.Unlock()
	return nil
}

// clear removes all static hostname mappings.
func (r *controlHostResolver) clear() {
	r.mu.Lock()
	clear(r.hosts)
	r.mu.Unlock()
}

// lookup returns mapped IPs if the hostname is registered statically.
func (r *controlHostResolver) lookup(host string) ([]netip.Addr, bool) {
	h := normalizeHostname(host)
	r.mu.RLock()
	ips, ok := r.hosts[h]
	r.mu.RUnlock()
	if !ok || len(ips) == 0 {
		return nil, false
	}
	out := make([]netip.Addr, len(ips))
	copy(out, ips)
	return out, true
}

// netResolver returns a *net.Resolver backed by an in-memory DNS responder that
// resolves mapped control hosts directly and delegates other names to the fallback.
func (r *controlHostResolver) netResolver() *net.Resolver {
	return &net.Resolver{
		PreferGo: true,
		Dial:     r.dialDNS,
	}
}

// installGlobalControlResolver wires the global control host resolver into Tailscale's dnscache.
func installGlobalControlResolver() {
	installResolverOnce.Do(func() {
		cache := dnscache.Get()
		cache.Forward = globalControlResolver.netResolver()
		// Keep dnscache TTL short so switching clusters/controlIp in the same process never
		// stays pinned to a stale 10-minute cached entry.
		cache.TTL = 5 * time.Second
	})
}

// controlDialContext wraps baseDial so connections to a mapped controlHost are dialed
// directly against its mapped IP while preserving SNI/HTTP Host semantics.
func (r *controlHostResolver) controlDialContext(
	baseDial func(ctx context.Context, network, addr string) (net.Conn, error),
) func(ctx context.Context, network, addr string) (net.Conn, error) {
	if baseDial == nil {
		d := &net.Dialer{}
		baseDial = d.DialContext
	}
	return func(ctx context.Context, network, addr string) (net.Conn, error) {
		host, port, err := net.SplitHostPort(addr)
		if err == nil {
			if ips, ok := r.lookup(host); ok && len(ips) > 0 {
				return baseDial(ctx, network, net.JoinHostPort(ips[0].String(), port))
			}
		}
		return baseDial(ctx, network, addr)
	}
}

func (r *controlHostResolver) dialDNS(ctx context.Context, _, _ string) (net.Conn, error) {
	clientConn, serverConn := net.Pipe()
	// Because net.Pipe() does not implement net.PacketConn, Go's net.Resolver.exchange
	// always uses dnsStreamRoundTrip (2-byte big-endian length-prefixed DNS framing).
	go r.serveDNSConn(ctx, serverConn)
	return clientConn, nil
}

func (r *controlHostResolver) serveDNSConn(ctx context.Context, conn net.Conn) {
	defer conn.Close()

	var lenBuf [2]byte
	if _, err := io.ReadFull(conn, lenBuf[:]); err != nil {
		return
	}
	qLen := int(binary.BigEndian.Uint16(lenBuf[:]))
	if qLen < 12 || qLen > 4096 {
		return
	}
	query := make([]byte, qLen)
	if _, err := io.ReadFull(conn, query); err != nil {
		return
	}

	resp := r.buildDNSResponse(ctx, query)
	if len(resp) == 0 {
		return
	}
	binary.BigEndian.PutUint16(lenBuf[:], uint16(len(resp)))
	_, _ = conn.Write(lenBuf[:])
	_, _ = conn.Write(resp)
}

func (r *controlHostResolver) buildDNSResponse(ctx context.Context, query []byte) []byte {
	qname, qtype, qclass, qEnd, err := parseDNSQuestion(query)
	if err != nil {
		return nil
	}

	var ips []netip.Addr
	var lookupErr error
	if mapped, ok := r.lookup(qname); ok {
		ips = mapped
	} else if r.fallbackLookup != nil {
		ips, lookupErr = r.fallbackLookup(ctx, qname)
	} else {
		lookupErr = errors.New("no resolver configured")
	}

	txID := binary.BigEndian.Uint16(query[0:2])
	reqFlags := binary.BigEndian.Uint16(query[2:4])
	rdBit := reqFlags & 0x0100

	// QR=1 (response), RA=1 (recursion available), copy RD
	respFlags := uint16(0x8080) | rdBit
	var answers [][]byte

	if lookupErr != nil {
		// RCODE=3 (NXDOMAIN)
		respFlags |= 3
	} else if qclass == dnsClassIN {
		for _, ip := range ips {
			ip = ip.Unmap()
			if qtype == dnsTypeA && ip.Is4() {
				b := ip.As4()
				answers = append(answers, encodeDNSAnswer(dnsTypeA, b[:]))
			} else if qtype == dnsTypeAAAA && ip.Is6() {
				b := ip.As16()
				answers = append(answers, encodeDNSAnswer(dnsTypeAAAA, b[:]))
			}
		}
	}

	questionBytes := query[12:qEnd]
	resp := make([]byte, 12, 12+len(questionBytes)+len(answers)*28)
	binary.BigEndian.PutUint16(resp[0:2], txID)
	binary.BigEndian.PutUint16(resp[2:4], respFlags)
	binary.BigEndian.PutUint16(resp[4:6], 1)                    // QDCOUNT
	binary.BigEndian.PutUint16(resp[6:8], uint16(len(answers))) // ANCOUNT
	binary.BigEndian.PutUint16(resp[8:10], 0)                   // NSCOUNT
	binary.BigEndian.PutUint16(resp[10:12], 0)                  // ARCOUNT
	resp = append(resp, questionBytes...)
	for _, ans := range answers {
		resp = append(resp, ans...)
	}
	return resp
}

func parseDNSQuestion(msg []byte) (name string, qtype, qclass uint16, nextOffset int, err error) {
	if len(msg) < 12 {
		return "", 0, 0, 0, errors.New("dns message too short")
	}
	qdcount := binary.BigEndian.Uint16(msg[4:6])
	if qdcount < 1 {
		return "", 0, 0, 0, errors.New("dns message has no question")
	}
	offset := 12
	var labels []string
	for {
		if offset >= len(msg) {
			return "", 0, 0, 0, errors.New("truncated dns name")
		}
		l := int(msg[offset])
		offset++
		if l == 0 {
			break
		}
		if l&0xC0 != 0 || offset+l > len(msg) {
			return "", 0, 0, 0, fmt.Errorf("invalid dns label length %d", l)
		}
		labels = append(labels, string(msg[offset:offset+l]))
		offset += l
	}
	if offset+4 > len(msg) {
		return "", 0, 0, 0, errors.New("truncated dns question footer")
	}
	qtype = binary.BigEndian.Uint16(msg[offset : offset+2])
	qclass = binary.BigEndian.Uint16(msg[offset+2 : offset+4])
	return strings.Join(labels, "."), qtype, qclass, offset + 4, nil
}

func encodeDNSAnswer(rrType uint16, rdata []byte) []byte {
	rec := make([]byte, 12+len(rdata))
	// Name pointer to offset 12 (0xC00C)
	binary.BigEndian.PutUint16(rec[0:2], 0xC00C)
	binary.BigEndian.PutUint16(rec[2:4], rrType)
	binary.BigEndian.PutUint16(rec[4:6], dnsClassIN)
	binary.BigEndian.PutUint32(rec[6:10], 60) // TTL 60s
	binary.BigEndian.PutUint16(rec[10:12], uint16(len(rdata)))
	copy(rec[12:], rdata)
	return rec
}
