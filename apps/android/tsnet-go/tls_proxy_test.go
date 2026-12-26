package tsnetbridge

import (
	"bufio"
	"context"
	"crypto"
	"crypto/ed25519"
	"crypto/rand"
	"crypto/rsa"
	"crypto/sha1"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/base64"
	"encoding/json"
	"io"
	"math/big"
	"net"
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"testing"
	"time"
)

func generateTestServerCert(t *testing.T, keyType string, notBefore, notAfter time.Time) (tls.Certificate, string) {
	t.Helper()
	var (
		pub  crypto.PublicKey
		priv crypto.Signer
		err  error
	)
	switch keyType {
	case "ed25519":
		pub, priv, err = ed25519.GenerateKey(rand.Reader)
	case "rsa":
		var rsaKey *rsa.PrivateKey
		rsaKey, err = rsa.GenerateKey(rand.Reader, 2048)
		if err == nil {
			pub = &rsaKey.PublicKey
			priv = rsaKey
		}
	default:
		t.Fatalf("unsupported keyType %q", keyType)
	}
	if err != nil {
		t.Fatalf("failed to generate %s key: %v", keyType, err)
	}

	tmpl := &x509.Certificate{
		SerialNumber: big.NewInt(1),
		Subject:      pkix.Name{CommonName: "starhive-test-node"},
		NotBefore:    notBefore,
		NotAfter:     notAfter,
		KeyUsage:     x509.KeyUsageDigitalSignature,
		ExtKeyUsage:  []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth},
		IPAddresses:  []net.IP{net.ParseIP("127.0.0.1")},
		DNSNames:     []string{"localhost", "control.hive.internal"},
	}
	der, err := x509.CreateCertificate(rand.Reader, tmpl, tmpl, pub, priv)
	if err != nil {
		t.Fatalf("failed to create %s certificate: %v", keyType, err)
	}
	leaf, err := x509.ParseCertificate(der)
	if err != nil {
		t.Fatalf("failed to parse %s certificate: %v", keyType, err)
	}
	return tls.Certificate{
		Certificate: [][]byte{der},
		PrivateKey:  priv,
		Leaf:        leaf,
	}, computeCertSPKIPin(leaf)
}

func startCustomTLSServer(t *testing.T, cert tls.Certificate, handler http.Handler) *httptest.Server {
	t.Helper()
	srv := httptest.NewUnstartedServer(handler)
	srv.TLS = &tls.Config{
		MinVersion:   tls.VersionTLS12,
		Certificates: []tls.Certificate{cert},
	}
	srv.StartTLS()
	t.Cleanup(srv.Close)
	return srv
}

func TestTlsProxyHttpEd25519AndRSAAndHeaderStripping(t *testing.T) {
	now := time.Now()
	edCert, edPin := generateTestServerCert(t, "ed25519", now.Add(-time.Hour), now.Add(24*time.Hour))
	rsaCert, rsaPin := generateTestServerCert(t, "rsa", now.Add(-time.Hour), now.Add(24*time.Hour))

	handler := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get(tlsProxyHeaderToken) != "" ||
			r.Header.Get(tlsProxyHeaderTarget) != "" ||
			r.Header.Get(tlsProxyHeaderSpkiPin) != "" ||
			r.Header.Get(tlsProxyHeaderRoute) != "" ||
			r.Header.Get(tlsProxyHeaderTimeoutMs) != "" {
			http.Error(w, "internal proxy headers leaked", http.StatusInternalServerError)
			return
		}
		w.Header().Set("X-Echo-Features", r.Header.Get("X-Starhive-Features"))
		w.Header().Set("Content-Type", "application/json")
		_, _ = io.WriteString(w, `{"ok":true}`)
	})

	edSrv := startCustomTLSServer(t, edCert, handler)
	rsaSrv := startCustomTLSServer(t, rsaCert, handler)

	proxy, err := startTlsProxy(nil)
	if err != nil {
		t.Fatalf("startTlsProxy failed: %v", err)
	}
	defer proxy.close()
	info := proxy.info()
	proxyBase := "http://" + net.JoinHostPort(info.Host, itoaPort(info.Port))

	cases := []struct {
		name   string
		target string
		pin    string
	}{
		{"ed25519", edSrv.Listener.Addr().String(), edPin},
		{"rsa", rsaSrv.Listener.Addr().String(), rsaPin},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			req, err := http.NewRequest(http.MethodGet, proxyBase+"/peer/pair/status/req1?foo=1", nil)
			if err != nil {
				t.Fatalf("new request: %v", err)
			}
			req.Header.Set(tlsProxyHeaderToken, info.Token)
			req.Header.Set(tlsProxyHeaderTarget, tc.target)
			req.Header.Set(tlsProxyHeaderSpkiPin, tc.pin)
			req.Header.Set(tlsProxyHeaderRoute, tlsProxyRouteDirect)
			req.Header.Set(tlsProxyHeaderTimeoutMs, "5000")
			req.Header.Set("X-Starhive-Features", "ws-v2")

			resp, err := http.DefaultClient.Do(req)
			if err != nil {
				t.Fatalf("proxy request failed: %v", err)
			}
			defer resp.Body.Close()
			body, _ := io.ReadAll(resp.Body)
			if resp.StatusCode != http.StatusOK {
				t.Fatalf("expected 200, got %d: %s", resp.StatusCode, string(body))
			}
			if resp.Header.Get("X-Echo-Features") != "ws-v2" {
				t.Fatalf("expected X-Starhive-Features preserved, got %q", resp.Header.Get("X-Echo-Features"))
			}
			if string(body) != `{"ok":true}` {
				t.Fatalf("unexpected body: %q", string(body))
			}
		})
	}
}

func TestTlsProxySecurityAndErrorClassification(t *testing.T) {
	now := time.Now()
	edCert, edPin := generateTestServerCert(t, "ed25519", now.Add(-time.Hour), now.Add(24*time.Hour))
	expiredCert, expiredPin := generateTestServerCert(t, "ed25519", now.Add(-48*time.Hour), now.Add(-24*time.Hour))
	_, wrongPin := generateTestServerCert(t, "ed25519", now.Add(-time.Hour), now.Add(24*time.Hour))

	okSrv := startCustomTLSServer(t, edCert, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = io.WriteString(w, "ok")
	}))
	expiredSrv := startCustomTLSServer(t, expiredCert, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = io.WriteString(w, "expired")
	}))

	proxy, err := startTlsProxy(nil)
	if err != nil {
		t.Fatalf("startTlsProxy failed: %v", err)
	}
	defer proxy.close()
	info := proxy.info()
	proxyBase := "http://" + net.JoinHostPort(info.Host, itoaPort(info.Port))

	t.Run("missing or invalid token returns 403", func(t *testing.T) {
		req, _ := http.NewRequest(http.MethodGet, proxyBase+"/api/health", nil)
		req.Header.Set(tlsProxyHeaderToken, "wrong-token")
		req.Header.Set(tlsProxyHeaderTarget, okSrv.Listener.Addr().String())
		req.Header.Set(tlsProxyHeaderSpkiPin, edPin)
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatalf("request failed: %v", err)
		}
		defer resp.Body.Close()
		if resp.StatusCode != http.StatusForbidden {
			t.Fatalf("expected 403, got %d", resp.StatusCode)
		}
	})

	t.Run("missing spki pin returns 400", func(t *testing.T) {
		req, _ := http.NewRequest(http.MethodGet, proxyBase+"/api/health", nil)
		req.Header.Set(tlsProxyHeaderToken, info.Token)
		req.Header.Set(tlsProxyHeaderTarget, okSrv.Listener.Addr().String())
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatalf("request failed: %v", err)
		}
		defer resp.Body.Close()
		if resp.StatusCode != http.StatusBadRequest {
			t.Fatalf("expected 400, got %d", resp.StatusCode)
		}
	})

	t.Run("spki pin mismatch returns 502 SPKI_PIN_MISMATCH", func(t *testing.T) {
		req, _ := http.NewRequest(http.MethodGet, proxyBase+"/api/health", nil)
		req.Header.Set(tlsProxyHeaderToken, info.Token)
		req.Header.Set(tlsProxyHeaderTarget, okSrv.Listener.Addr().String())
		req.Header.Set(tlsProxyHeaderSpkiPin, wrongPin)
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatalf("request failed: %v", err)
		}
		defer resp.Body.Close()
		if resp.StatusCode != http.StatusBadGateway {
			t.Fatalf("expected 502, got %d", resp.StatusCode)
		}
		if got := resp.Header.Get(tlsProxyErrorCodeHeader); got != tlsProxyErrSpkiPinMismatch {
			t.Fatalf("expected %s, got %q", tlsProxyErrSpkiPinMismatch, got)
		}
	})

	t.Run("expired cert returns 502 CERT_EXPIRED", func(t *testing.T) {
		req, _ := http.NewRequest(http.MethodGet, proxyBase+"/api/health", nil)
		req.Header.Set(tlsProxyHeaderToken, info.Token)
		req.Header.Set(tlsProxyHeaderTarget, expiredSrv.Listener.Addr().String())
		req.Header.Set(tlsProxyHeaderSpkiPin, expiredPin)
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatalf("request failed: %v", err)
		}
		defer resp.Body.Close()
		if resp.StatusCode != http.StatusBadGateway {
			t.Fatalf("expected 502, got %d", resp.StatusCode)
		}
		if got := resp.Header.Get(tlsProxyErrorCodeHeader); got != tlsProxyErrCertExpired {
			t.Fatalf("expected %s, got %q", tlsProxyErrCertExpired, got)
		}
	})

	t.Run("tsnet route when not running returns 502 TSNET_NOT_RUNNING", func(t *testing.T) {
		req, _ := http.NewRequest(http.MethodGet, proxyBase+"/api/health", nil)
		req.Header.Set(tlsProxyHeaderToken, info.Token)
		req.Header.Set(tlsProxyHeaderTarget, okSrv.Listener.Addr().String())
		req.Header.Set(tlsProxyHeaderSpkiPin, edPin)
		req.Header.Set(tlsProxyHeaderRoute, tlsProxyRouteTsnet)
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatalf("request failed: %v", err)
		}
		defer resp.Body.Close()
		if resp.StatusCode != http.StatusBadGateway {
			t.Fatalf("expected 502, got %d", resp.StatusCode)
		}
		if got := resp.Header.Get(tlsProxyErrorCodeHeader); got != tlsProxyErrTsnetNotRunning {
			t.Fatalf("expected %s, got %q", tlsProxyErrTsnetNotRunning, got)
		}
	})
}

func TestTlsProxyWebSocketUpgradeAnd401Passthrough(t *testing.T) {
	now := time.Now()
	edCert, edPin := generateTestServerCert(t, "ed25519", now.Add(-time.Hour), now.Add(24*time.Hour))

	wsHandler := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Cookie") != "starhive_session=valid" {
			http.Error(w, "unauthorized", http.StatusUnauthorized)
			return
		}
		key := r.Header.Get("Sec-WebSocket-Key")
		sum := sha1.Sum([]byte(key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"))
		accept := base64.StdEncoding.EncodeToString(sum[:])

		hj := w.(http.Hijacker)
		conn, rw, err := hj.Hijack()
		if err != nil {
			return
		}
		defer conn.Close()
		_, _ = io.WriteString(conn,
			"HTTP/1.1 101 Switching Protocols\r\n"+
				"Upgrade: websocket\r\n"+
				"Connection: Upgrade\r\n"+
				"Sec-WebSocket-Accept: "+accept+"\r\n\r\n",
		)
		buf := make([]byte, 4)
		if _, err := io.ReadFull(rw, buf); err == nil {
			_, _ = conn.Write([]byte("PONG"))
		}
	})

	wsSrv := startCustomTLSServer(t, edCert, wsHandler)

	var tsnetDialCalls int
	proxy, err := startTlsProxy(func() dialFunc {
		return func(ctx context.Context, network, addr string) (net.Conn, error) {
			tsnetDialCalls++
			var d net.Dialer
			return d.DialContext(ctx, network, addr)
		}
	})
	if err != nil {
		t.Fatalf("startTlsProxy failed: %v", err)
	}
	defer proxy.close()
	info := proxy.info()
	proxyAddr := net.JoinHostPort(info.Host, itoaPort(info.Port))

	t.Run("non-101 401 response is passed through verbatim", func(t *testing.T) {
		conn, err := net.DialTimeout("tcp", proxyAddr, 3*time.Second)
		if err != nil {
			t.Fatalf("dial proxy: %v", err)
		}
		defer conn.Close()
		rawReq := "GET /ws/ui HTTP/1.1\r\n" +
			"Host: " + proxyAddr + "\r\n" +
			"Upgrade: websocket\r\n" +
			"Connection: Upgrade\r\n" +
			"Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n" +
			"Sec-WebSocket-Version: 13\r\n" +
			tlsProxyHeaderToken + ": " + info.Token + "\r\n" +
			tlsProxyHeaderTarget + ": " + wsSrv.Listener.Addr().String() + "\r\n" +
			tlsProxyHeaderSpkiPin + ": " + edPin + "\r\n" +
			tlsProxyHeaderRoute + ": " + tlsProxyRouteTsnet + "\r\n\r\n"
		if _, err := io.WriteString(conn, rawReq); err != nil {
			t.Fatalf("write upgrade req: %v", err)
		}
		resp, err := http.ReadResponse(bufio.NewReader(conn), nil)
		if err != nil {
			t.Fatalf("read response: %v", err)
		}
		defer resp.Body.Close()
		if resp.StatusCode != http.StatusUnauthorized {
			t.Fatalf("expected 401 passthrough, got %d", resp.StatusCode)
		}
	})

	t.Run("101 upgrade tunnels bidirectional bytes over ed25519 tls", func(t *testing.T) {
		conn, err := net.DialTimeout("tcp", proxyAddr, 3*time.Second)
		if err != nil {
			t.Fatalf("dial proxy: %v", err)
		}
		defer conn.Close()
		rawReq := "GET /ws/ui HTTP/1.1\r\n" +
			"Host: " + proxyAddr + "\r\n" +
			"Cookie: starhive_session=valid\r\n" +
			"Upgrade: websocket\r\n" +
			"Connection: Upgrade\r\n" +
			"Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n" +
			"Sec-WebSocket-Version: 13\r\n" +
			tlsProxyHeaderToken + ": " + info.Token + "\r\n" +
			tlsProxyHeaderTarget + ": " + wsSrv.Listener.Addr().String() + "\r\n" +
			tlsProxyHeaderSpkiPin + ": " + edPin + "\r\n" +
			tlsProxyHeaderRoute + ": " + tlsProxyRouteTsnet + "\r\n\r\n"
		if _, err := io.WriteString(conn, rawReq); err != nil {
			t.Fatalf("write upgrade req: %v", err)
		}
		br := bufio.NewReader(conn)
		resp, err := http.ReadResponse(br, nil)
		if err != nil {
			t.Fatalf("read 101 response: %v", err)
		}
		if resp.StatusCode != http.StatusSwitchingProtocols {
			t.Fatalf("expected 101, got %d", resp.StatusCode)
		}
		if _, err := io.WriteString(conn, "PING"); err != nil {
			t.Fatalf("write ws payload: %v", err)
		}
		reply := make([]byte, 4)
		if _, err := io.ReadFull(br, reply); err != nil {
			t.Fatalf("read ws reply: %v", err)
		}
		if string(reply) != "PONG" {
			t.Fatalf("expected PONG, got %q", string(reply))
		}
		if tsnetDialCalls < 2 {
			t.Fatalf("expected tsnet dial provider to be invoked, got %d", tsnetDialCalls)
		}
	})
}

func TestEnsureAndStopTlsProxyLifecycle(t *testing.T) {
	t.Cleanup(func() {
		_ = StopTlsProxy()
	})
	raw1, err := EnsureTlsProxyJson()
	if err != nil {
		t.Fatalf("EnsureTlsProxyJson failed: %v", err)
	}
	var info1 tlsProxyInfo
	if err := json.Unmarshal([]byte(raw1), &info1); err != nil {
		t.Fatalf("unmarshal info1: %v", err)
	}
	if info1.Host != "127.0.0.1" || info1.Port <= 0 || len(info1.Token) != 64 {
		t.Fatalf("unexpected tls proxy info: %+v", info1)
	}

	raw2, err := EnsureTlsProxyJson()
	if err != nil {
		t.Fatalf("second EnsureTlsProxyJson failed: %v", err)
	}
	if strings.TrimSpace(raw1) != strings.TrimSpace(raw2) {
		t.Fatalf("expected idempotent singleton proxy info, got %s vs %s", raw1, raw2)
	}

	if err := StopTlsProxy(); err != nil {
		t.Fatalf("StopTlsProxy failed: %v", err)
	}
	if err := StopTlsProxy(); err != nil {
		t.Fatalf("second StopTlsProxy should be idempotent, got: %v", err)
	}
}

func itoaPort(port int) string {
	return strconv.Itoa(port)
}
