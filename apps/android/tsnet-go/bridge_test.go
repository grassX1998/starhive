package tsnetbridge

import (
	"bufio"
	"bytes"
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/sha256"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/base64"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"encoding/pem"
	"io"
	"math/big"
	"net"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"tailscale.com/logpolicy"
	"tailscale.com/net/tlsdial"
)

func TestParseAndValidateConfig(t *testing.T) {
	t.Run("valid config derives controlUrl", func(t *testing.T) {
		cfg, err := parseAndValidateConfig(`{
			"stateDir": "/tmp/tsnet-test",
			"controlHost": "control.hive.internal",
			"controlIp": "198.51.100.10",
			"controlPort": 8444
		}`)
		if err != nil {
			t.Fatalf("unexpected error: %v", err)
		}
		if cfg.ControlURL != "https://control.hive.internal:8444" {
			t.Fatalf("unexpected controlUrl: %q", cfg.ControlURL)
		}
		if cfg.Hostname != defaultHostname {
			t.Fatalf("expected default hostname %q, got %q", defaultHostname, cfg.Hostname)
		}
	})

	t.Run("valid config extracts host and port from controlUrl", func(t *testing.T) {
		cfg, err := parseAndValidateConfig(`{
			"stateDir": "/tmp/tsnet-test",
			"controlUrl": "https://control.hive.internal:9444"
		}`)
		if err != nil {
			t.Fatalf("unexpected error: %v", err)
		}
		if cfg.ControlHost != "control.hive.internal" || cfg.ControlPort != 9444 {
			t.Fatalf("unexpected host/port: %s:%d", cfg.ControlHost, cfg.ControlPort)
		}
	})

	invalidCases := []struct {
		name string
		raw  string
	}{
		{"empty", ""},
		{"bad json", "{not-json"},
		{"missing stateDir", `{"controlHost":"control.hive.internal"}`},
		{"missing controlHost", `{"stateDir":"/tmp/a"}`},
		{"http controlUrl", `{"stateDir":"/tmp/a","controlUrl":"http://control.hive.internal:8444"}`},
		{"invalid controlIp", `{"stateDir":"/tmp/a","controlHost":"control.hive.internal","controlIp":"not-an-ip"}`},
		{"invalid controlPort", `{"stateDir":"/tmp/a","controlHost":"control.hive.internal","controlPort":70000}`},
		{"invalid controlPin", `{"stateDir":"/tmp/a","controlHost":"control.hive.internal","controlPin":"sha256/single-slash"}`},
		{"invalid caSha256", `{"stateDir":"/tmp/a","controlHost":"control.hive.internal","caSha256":"too-short"}`},
		{"timeout too small", `{"stateDir":"/tmp/a","controlHost":"control.hive.internal","startupTimeoutMs":100}`},
	}

	for _, tc := range invalidCases {
		t.Run(tc.name, func(t *testing.T) {
			if _, err := parseAndValidateConfig(tc.raw); err == nil {
				t.Fatalf("expected error for case %q, got nil", tc.name)
			}
		})
	}
}

func TestAndroidNetmonInterfaceGetterFallbackAndInjection(t *testing.T) {
	origFn := systemNetIfacesFn
	t.Cleanup(func() {
		netmonMu.Lock()
		systemNetIfacesFn = origFn
		injectedInterfaces = nil
		netmonMu.Unlock()
	})

	// Simulate Android 11+ SELinux netlinkrib: permission denied.
	netmonMu.Lock()
	systemNetIfacesFn = func() ([]net.Interface, error) {
		return nil, errNetlinkDenied
	}
	injectedInterfaces = nil
	netmonMu.Unlock()

	ifaces, err := safeGetInterfaces()
	if err != nil {
		t.Fatalf("expected fallback interfaces without error, got: %v", err)
	}
	if len(ifaces) < 2 {
		t.Fatalf("expected at least 2 fallback interfaces, got %d", len(ifaces))
	}

	// Inject explicit interface list from Kotlin including default route & gateway.
	if err := SetInterfacesJson(`[{"name":"wlan0","index":3,"mtu":1500,"up":true,"addrs":["192.168.1.42/24","2001:db8::42/64"],"defaultRoute":true,"gateway":"192.168.1.1"}]`); err != nil {
		t.Fatalf("SetInterfacesJson failed: %v", err)
	}
	ifaces, err = safeGetInterfaces()
	if err != nil {
		t.Fatalf("safeGetInterfaces failed: %v", err)
	}
	if len(ifaces) != 1 || ifaces[0].Name != "wlan0" {
		t.Fatalf("expected injected wlan0 interface, got %+v", ifaces)
	}
	addrs, err := ifaces[0].Addrs()
	if err != nil || len(addrs) != 2 {
		t.Fatalf("expected 2 injected addrs, got %v (err=%v)", addrs, err)
	}
	netmonMu.RLock()
	gotIf, gotGw := lastDefaultRouteIfName, lastDefaultGateway
	netmonMu.RUnlock()
	if gotIf != "wlan0" || gotGw != "192.168.1.1" {
		t.Fatalf("expected default route wlan0 via 192.168.1.1, got %q via %q", gotIf, gotGw)
	}

	if err := SetInterfacesJson("[]"); err != nil {
		t.Fatalf("clearing interfaces failed: %v", err)
	}
	netmonMu.RLock()
	gotIf, gotGw = lastDefaultRouteIfName, lastDefaultGateway
	netmonMu.RUnlock()
	if gotIf != "" || gotGw != "" {
		t.Fatalf("expected cleared default route, got %q via %q", gotIf, gotGw)
	}
}

func TestControlHostResolverAndDialer(t *testing.T) {
	var fallbackCalled atomic.Bool
	resolver := newControlHostResolver(func(_ context.Context, host string) ([]netip.Addr, error) {
		fallbackCalled.Store(true)
		if host == "public.example" {
			return []netip.Addr{netip.MustParseAddr("203.0.113.7")}, nil
		}
		return nil, os.ErrNotExist
	})

	if err := resolver.setHost("control.unit-test.internal", netip.MustParseAddr("198.51.100.42")); err != nil {
		t.Fatalf("setHost failed: %v", err)
	}
	if err := resolver.setHost("control.hive.internal", netip.MustParseAddr("198.51.100.42")); err != nil {
		t.Fatalf("setHost failed: %v", err)
	}

	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()

	// 1. Mapped private control host resolves directly without /etc/hosts or fallback.
	addrs, err := resolver.netResolver().LookupHost(ctx, "control.unit-test.internal")
	if err != nil {
		t.Fatalf("LookupHost(control.unit-test.internal) failed: %v", err)
	}
	if len(addrs) != 1 || addrs[0] != "198.51.100.42" {
		t.Fatalf("expected [198.51.100.42], got %v", addrs)
	}
	if fallbackCalled.Load() {
		t.Fatalf("fallback resolver should not be called for mapped control host")
	}

	// 2. Non-mapped host delegates to fallback resolver.
	pubAddrs, err := resolver.netResolver().LookupHost(ctx, "public.example")
	if err != nil {
		t.Fatalf("LookupHost(public.example) failed: %v", err)
	}
	if !fallbackCalled.Load() || len(pubAddrs) != 1 || pubAddrs[0] != "203.0.113.7" {
		t.Fatalf("expected fallback result [203.0.113.7], got %v", pubAddrs)
	}

	// 3. controlDialContext rewrites controlHost:port -> controlIp:port.
	var dialedAddr string
	dialFn := resolver.controlDialContext(func(_ context.Context, _, addr string) (net.Conn, error) {
		dialedAddr = addr
		c1, c2 := net.Pipe()
		_ = c2.Close()
		return c1, nil
	})
	conn, err := dialFn(ctx, "tcp", "control.hive.internal:8444")
	if err != nil {
		t.Fatalf("ControlDialContext failed: %v", err)
	}
	_ = conn.Close()
	if dialedAddr != "198.51.100.42:8444" {
		t.Fatalf("expected rewritten dial addr 198.51.100.42:8444, got %q", dialedAddr)
	}
}

func generateTestCAAndServerCert(t *testing.T, dnsName string) (caPEM []byte, caCert *x509.Certificate, serverTLSCert tls.Certificate, serverLeaf *x509.Certificate) {
	t.Helper()

	caKey, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatalf("generate CA key: %v", err)
	}
	caTmpl := &x509.Certificate{
		SerialNumber:          big.NewInt(1),
		Subject:               pkix.Name{CommonName: "Starhive Test CA"},
		NotBefore:             time.Now().Add(-time.Hour),
		NotAfter:              time.Now().Add(24 * time.Hour),
		KeyUsage:              x509.KeyUsageCertSign | x509.KeyUsageCRLSign,
		BasicConstraintsValid: true,
		IsCA:                  true,
	}
	caDER, err := x509.CreateCertificate(rand.Reader, caTmpl, caTmpl, &caKey.PublicKey, caKey)
	if err != nil {
		t.Fatalf("create CA cert: %v", err)
	}
	caCert, err = x509.ParseCertificate(caDER)
	if err != nil {
		t.Fatalf("parse CA cert: %v", err)
	}
	caPEM = pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: caDER})

	srvKey, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatalf("generate server key: %v", err)
	}
	srvTmpl := &x509.Certificate{
		SerialNumber: big.NewInt(2),
		Subject:      pkix.Name{CommonName: dnsName},
		DNSNames:     []string{dnsName},
		IPAddresses:  []net.IP{net.ParseIP("127.0.0.1")},
		NotBefore:    time.Now().Add(-time.Hour),
		NotAfter:     time.Now().Add(24 * time.Hour),
		KeyUsage:     x509.KeyUsageDigitalSignature,
		ExtKeyUsage:  []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth},
	}
	srvDER, err := x509.CreateCertificate(rand.Reader, srvTmpl, caCert, &srvKey.PublicKey, caKey)
	if err != nil {
		t.Fatalf("create server cert: %v", err)
	}
	serverLeaf, err = x509.ParseCertificate(srvDER)
	if err != nil {
		t.Fatalf("parse server cert: %v", err)
	}
	serverTLSCert = tls.Certificate{
		Certificate: [][]byte{srvDER, caDER},
		PrivateKey:  srvKey,
	}
	return caPEM, caCert, serverTLSCert, serverLeaf
}

func TestCAFingerprintAndPinnedBootstrapFetch(t *testing.T) {
	caPEM, caCert, srvCert, srvLeaf := generateTestCAAndServerCert(t, "control.hive.internal")
	derSum := sha256.Sum256(caCert.Raw)
	pemSum := sha256.Sum256(caPEM)

	caB64Url := base64.RawURLEncoding.EncodeToString(derSum[:])
	caHex := hex.EncodeToString(derSum[:])
	pemB64Url := base64.RawURLEncoding.EncodeToString(pemSum[:])

	if _, err := verifyCAFingerprint(caPEM, caB64Url); err != nil {
		t.Fatalf("DER base64url fingerprint should pass: %v", err)
	}
	if _, err := verifyCAFingerprint(caPEM, caHex); err != nil {
		t.Fatalf("DER hex fingerprint should pass: %v", err)
	}
	if _, err := verifyCAFingerprint(caPEM, pemB64Url); err != nil {
		t.Fatalf("PEM base64url fingerprint should pass: %v", err)
	}
	wrongHash := base64.RawURLEncoding.EncodeToString(bytes.Repeat([]byte{0xAB}, 32))
	if _, err := verifyCAFingerprint(caPEM, wrongHash); err == nil {
		t.Fatalf("expected fingerprint mismatch error")
	}

	// Start a local HTTPS server serving /bootstrap/ca.crt with self-signed CA.
	ts := httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != bootstrapCAPath {
			http.NotFound(w, r)
			return
		}
		w.Header().Set("Content-Type", "application/x-pem-file")
		_, _ = w.Write(caPEM)
	}))
	ts.TLS = &tls.Config{Certificates: []tls.Certificate{srvCert}}
	ts.StartTLS()
	defer ts.Close()

	_, portStr, err := net.SplitHostPort(ts.Listener.Addr().String())
	if err != nil {
		t.Fatalf("split listener addr: %v", err)
	}
	port, _ := strconv.Atoi(portStr)
	validPin := computeCertSPKIPin(srvLeaf)

	origSSL := os.Getenv("SSL_CERT_FILE")
	t.Cleanup(func() {
		if origSSL == "" {
			_ = os.Unsetenv("SSL_CERT_FILE")
		} else {
			_ = os.Setenv("SSL_CERT_FILE", origSSL)
		}
	})

	stateDir := t.TempDir()
	cfg := tsnetConfig{
		StateDir:    stateDir,
		ControlHost: "control.hive.internal",
		ControlIP:   "127.0.0.1",
		ControlPort: port,
		ControlPin:  validPin,
		CASha256:    caB64Url,
	}
	if err := cfg.normalizeAndValidate(); err != nil {
		t.Fatalf("config normalize failed: %v", err)
	}

	// 1. Valid SPKI pin + valid CA SHA-256 persists ca.crt and sets SSL_CERT_FILE.
	caPath, pool, err := resolveAndInstallCA(context.Background(), cfg)
	if err != nil {
		t.Fatalf("resolveAndInstallCA failed: %v", err)
	}
	if pool == nil || caPath != filepath.Join(stateDir, managedCACertSuffix) {
		t.Fatalf("unexpected caPath=%q pool=%v", caPath, pool)
	}
	if got := os.Getenv("SSL_CERT_FILE"); got != caPath {
		t.Fatalf("expected SSL_CERT_FILE=%q, got %q", caPath, got)
	}

	// 2. Wrong SPKI pin must fail TLS handshake (fail-closed).
	badPinCfg := cfg
	badPinCfg.StateDir = t.TempDir()
	badPinCfg.ControlPin = "sha256//" + base64.StdEncoding.EncodeToString(bytes.Repeat([]byte{0x11}, 32))
	if _, _, err := resolveAndInstallCA(context.Background(), badPinCfg); err == nil {
		t.Fatalf("expected SPKI pin mismatch error, got nil")
	}

	// 3. Wrong CA SHA-256 must reject and not persist ca.crt.
	badCACfg := cfg
	badCACfg.StateDir = t.TempDir()
	badCACfg.CASha256 = wrongHash
	if _, _, err := resolveAndInstallCA(context.Background(), badCACfg); err == nil {
		t.Fatalf("expected CA SHA-256 mismatch error, got nil")
	}
	if _, statErr := os.Stat(filepath.Join(badCACfg.StateDir, managedCACertSuffix)); !os.IsNotExist(statErr) {
		t.Fatalf("unverified CA must not be persisted on disk")
	}
}

func TestLocalProxyAuthAndShutdownCleanup(t *testing.T) {
	// Echo backend server simulating a Tailnet target.
	backendLn, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatalf("backend listen: %v", err)
	}
	defer backendLn.Close()
	go func() {
		for {
			c, err := backendLn.Accept()
			if err != nil {
				return
			}
			go func(conn net.Conn) {
				defer conn.Close()
				_, _ = io.Copy(conn, conn)
			}(c)
		}
	}()

	var dialedTarget string
	proxy, err := startLocalProxy(func(ctx context.Context, network, addr string) (net.Conn, error) {
		dialedTarget = addr
		var d net.Dialer
		return d.DialContext(ctx, network, backendLn.Addr().String())
	})
	if err != nil {
		t.Fatalf("startLocalProxy failed: %v", err)
	}
	defer proxy.close()

	host, port := proxy.addr()
	if host != "127.0.0.1" || port <= 0 {
		t.Fatalf("expected 127.0.0.1:<port>, got %s:%d", host, port)
	}
	user, pass := proxy.credentials()
	if user == "" || len(pass) < 32 {
		t.Fatalf("expected strong random proxy credentials, got user=%q len(pass)=%d", user, len(pass))
	}
	proxyAddr := net.JoinHostPort(host, strconv.Itoa(port))

	// 1. HTTP CONNECT without auth -> 407.
	t.Run("HTTP CONNECT rejects missing auth", func(t *testing.T) {
		conn, err := net.DialTimeout("tcp", proxyAddr, 2*time.Second)
		if err != nil {
			t.Fatalf("dial proxy: %v", err)
		}
		defer conn.Close()
		_, _ = io.WriteString(conn, "CONNECT 100.64.0.10:8445 HTTP/1.1\r\nHost: 100.64.0.10:8445\r\n\r\n")
		line, err := bufio.NewReader(conn).ReadString('\n')
		if err != nil {
			t.Fatalf("read response: %v", err)
		}
		if !strings.Contains(line, "407") {
			t.Fatalf("expected 407, got %q", line)
		}
	})

	// 2. HTTP CONNECT with valid Basic auth -> 200 + bidirectional echo.
	t.Run("HTTP CONNECT forwards with valid auth", func(t *testing.T) {
		conn, err := net.DialTimeout("tcp", proxyAddr, 2*time.Second)
		if err != nil {
			t.Fatalf("dial proxy: %v", err)
		}
		defer conn.Close()
		auth := base64.StdEncoding.EncodeToString([]byte(user + ":" + pass))
		_, _ = io.WriteString(conn, "CONNECT 100.64.0.10:8445 HTTP/1.1\r\nHost: 100.64.0.10:8445\r\nProxy-Authorization: Basic "+auth+"\r\n\r\n")
		br := bufio.NewReader(conn)
		statusLine, err := br.ReadString('\n')
		if err != nil || !strings.Contains(statusLine, "200") {
			t.Fatalf("expected 200 Connection Established, got %q (err=%v)", statusLine, err)
		}
		// Drain blank line.
		if _, err := br.ReadString('\n'); err != nil {
			t.Fatalf("read header end: %v", err)
		}
		if _, err := io.WriteString(conn, "hello-tsnet"); err != nil {
			t.Fatalf("write tunnel: %v", err)
		}
		buf := make([]byte, len("hello-tsnet"))
		if _, err := io.ReadFull(br, buf); err != nil {
			t.Fatalf("read tunnel echo: %v", err)
		}
		if string(buf) != "hello-tsnet" {
			t.Fatalf("expected hello-tsnet, got %q", string(buf))
		}
		if dialedTarget != "100.64.0.10:8445" {
			t.Fatalf("expected dialedTarget 100.64.0.10:8445, got %q", dialedTarget)
		}
	})

	// 3. SOCKS5 rejects no-auth method 0x00.
	t.Run("SOCKS5 rejects unauthenticated client", func(t *testing.T) {
		conn, err := net.DialTimeout("tcp", proxyAddr, 2*time.Second)
		if err != nil {
			t.Fatalf("dial proxy: %v", err)
		}
		defer conn.Close()
		_, _ = conn.Write([]byte{0x05, 0x01, 0x00})
		resp := make([]byte, 2)
		if _, err := io.ReadFull(conn, resp); err != nil {
			t.Fatalf("read socks5 greeting resp: %v", err)
		}
		if resp[0] != 0x05 || resp[1] != 0xFF {
			t.Fatalf("expected [0x05 0xFF], got %v", resp)
		}
	})

	// 4. SOCKS5 forwards with valid RFC 1929 username/password.
	t.Run("SOCKS5 forwards with valid credentials", func(t *testing.T) {
		conn, err := net.DialTimeout("tcp", proxyAddr, 2*time.Second)
		if err != nil {
			t.Fatalf("dial proxy: %v", err)
		}
		defer conn.Close()
		// Offer user/pass auth (0x02).
		_, _ = conn.Write([]byte{0x05, 0x01, 0x02})
		resp := make([]byte, 2)
		if _, err := io.ReadFull(conn, resp); err != nil || resp[1] != 0x02 {
			t.Fatalf("expected method 0x02, got %v (err=%v)", resp, err)
		}
		// Send credentials.
		authReq := []byte{0x01, byte(len(user))}
		authReq = append(authReq, []byte(user)...)
		authReq = append(authReq, byte(len(pass)))
		authReq = append(authReq, []byte(pass)...)
		_, _ = conn.Write(authReq)
		if _, err := io.ReadFull(conn, resp); err != nil || resp[1] != 0x00 {
			t.Fatalf("expected auth success [0x01 0x00], got %v (err=%v)", resp, err)
		}
		// CONNECT 100.64.0.20:8443.
		req := []byte{0x05, 0x01, 0x00, 0x01, 100, 64, 0, 20, 0, 0}
		binary.BigEndian.PutUint16(req[8:10], 8443)
		_, _ = conn.Write(req)
		reply := make([]byte, 10)
		if _, err := io.ReadFull(conn, reply); err != nil || reply[1] != 0x00 {
			t.Fatalf("expected socks5 connect success, got %v (err=%v)", reply, err)
		}
		_, _ = io.WriteString(conn, "socks5-ok")
		buf := make([]byte, len("socks5-ok"))
		if _, err := io.ReadFull(conn, buf); err != nil || string(buf) != "socks5-ok" {
			t.Fatalf("expected socks5-ok echo, got %q (err=%v)", string(buf), err)
		}
		if dialedTarget != "100.64.0.20:8443" {
			t.Fatalf("expected dialedTarget 100.64.0.20:8443, got %q", dialedTarget)
		}
	})

	// 5. close shuts down listener and is idempotent.
	if err := proxy.close(); err != nil {
		t.Fatalf("proxy.close failed: %v", err)
	}
	if err := proxy.close(); err != nil {
		t.Fatalf("second proxy.close should be idempotent, got: %v", err)
	}
	if conn, err := net.DialTimeout("tcp", proxyAddr, 300*time.Millisecond); err == nil {
		_ = conn.Close()
		t.Fatalf("proxy listener should be closed after Close()")
	}
}

func TestStatusJsonWhenStopped(t *testing.T) {
	if err := Stop(); err != nil {
		t.Fatalf("Stop() when already stopped should succeed: %v", err)
	}
	var st tsnetStatus
	if err := json.Unmarshal([]byte(StatusJson()), &st); err != nil {
		t.Fatalf("StatusJson returned invalid JSON: %v", err)
	}
	if st.Running || st.State != "stopped" {
		t.Fatalf("expected stopped status, got %+v", st)
	}
}

func TestSanitizeLogTextRedactsSecrets(t *testing.T) {
	raw := `authKey="hskey-secret-12345" preAuthKey=tskey-auth-999 controlPin=sha256//AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA= token: my-poll-tok Authorization: Bearer superSecretBearer123`
	clean := sanitizeLogText(raw)
	for _, forbidden := range []string{
		"hskey-secret-12345",
		"tskey-auth-999",
		"AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=",
		"my-poll-tok",
		"superSecretBearer123",
	} {
		if strings.Contains(clean, forbidden) {
			t.Fatalf("expected %q to be redacted in %q", forbidden, clean)
		}
	}
	if !strings.Contains(clean, "[REDACTED]") {
		t.Fatalf("expected [REDACTED] placeholder in %q", clean)
	}
}

func TestPanicRecoveryAndConcurrentStopSafety(t *testing.T) {
	var captured []string
	logSinkMu.Lock()
	origSink := logSink
	logSink = func(level, tag, msg string) {
		captured = append(captured, level+":"+tag+":"+msg)
	}
	logSinkMu.Unlock()
	t.Cleanup(func() {
		logSinkMu.Lock()
		logSink = origSink
		logSinkMu.Unlock()
		_ = Stop()
	})

	// 1. recoverAsError converts a panic into a sanitized error.
	var err error
	func() {
		defer recoverAsError("Start", &err)
		panic("boom authKey=hskey-panic-secret")
	}()
	if err == nil || !strings.Contains(err.Error(), "panic in Start") {
		t.Fatalf("expected recovered panic error, got %v", err)
	}
	if strings.Contains(err.Error(), "hskey-panic-secret") {
		t.Fatalf("panic error leaked secret: %v", err)
	}

	// 2. runServerUp recovers panics in srv.Up goroutine and marks inst.state = "error".
	upCtx, upCancel := context.WithCancel(context.Background())
	inst := &runtimeInstance{
		cfg:      tsnetConfig{ControlHost: "control.hive.internal"},
		state:    "starting",
		opCtx:    upCtx,
		cancelUp: upCancel,
	}
	rtMu.Lock()
	rt = inst
	rtMu.Unlock()

	runServerUp(inst, upCtx, time.Second, func(context.Context) error {
		panic("simulated up crash token=secret-tok-77")
	})

	var st tsnetStatus
	if err := json.Unmarshal([]byte(StatusJson()), &st); err != nil {
		t.Fatalf("StatusJson invalid JSON after Up panic: %v", err)
	}
	if st.State != "error" || !strings.Contains(st.LastError, "panic in tsnet Up") {
		t.Fatalf("expected error state after Up panic, got %+v", st)
	}
	if strings.Contains(st.LastError, "secret-tok-77") {
		t.Fatalf("lastError leaked secret: %q", st.LastError)
	}

	// 3. Stop() marks instance closed and Rebind()/StatusJson() remain safe after Stop().
	if err := Stop(); err != nil {
		t.Fatalf("Stop() failed: %v", err)
	}
	if err := Rebind(); err == nil {
		t.Fatalf("expected Rebind() error when stopped")
	}
	if err := NotifyNetworkChanged(); err == nil {
		t.Fatalf("expected NotifyNetworkChanged() error when stopped")
	}
	if err := json.Unmarshal([]byte(StatusJson()), &st); err != nil {
		t.Fatalf("StatusJson invalid after Stop: %v", err)
	}
	if st.Running || st.State != "stopped" {
		t.Fatalf("expected stopped status after Stop, got %+v", st)
	}
	if len(captured) == 0 {
		t.Fatalf("expected sanitized lifecycle/error logs to be captured")
	}
}

func TestControlLogCollectorAndUpDiagnostics(t *testing.T) {
	var captured []string
	logSinkMu.Lock()
	origSink := logSink
	logSink = func(level, tag, msg string) {
		captured = append(captured, level+":"+tag+":"+msg)
	}
	logSinkMu.Unlock()
	t.Cleanup(func() {
		logSinkMu.Lock()
		logSink = origSink
		logSinkMu.Unlock()
		_ = Stop()
	})

	collector := newControlLogCollector()
	collector.recordLog("routine info line without issues")
	if got := collector.lastError(); got != "" {
		t.Fatalf("expected empty lastControlError for routine info, got %q", got)
	}
	collector.recordLog("control: register failed: capability version 141 unsupported authKey=hskey-secret-abc")
	gotCtrl := collector.lastError()
	if !strings.Contains(gotCtrl, "capability version 141 unsupported") {
		t.Fatalf("expected control error captured, got %q", gotCtrl)
	}
	if strings.Contains(gotCtrl, "hskey-secret-abc") {
		t.Fatalf("lastControlError leaked authKey: %q", gotCtrl)
	}

	upCtx, upCancel := context.WithCancel(context.Background())
	inst := &runtimeInstance{
		cfg:          tsnetConfig{ControlHost: "control.hive.internal"},
		state:        "starting",
		logCollector: collector,
		opCtx:        upCtx,
		cancelUp:     upCancel,
	}
	rtMu.Lock()
	rt = inst
	rtMu.Unlock()

	runServerUp(inst, upCtx, 50*time.Millisecond, func(ctx context.Context) error {
		<-ctx.Done()
		return ctx.Err()
	})

	var st tsnetStatus
	if err := json.Unmarshal([]byte(StatusJson()), &st); err != nil {
		t.Fatalf("StatusJson invalid JSON: %v", err)
	}
	if st.State != "error" {
		t.Fatalf("expected error state, got %+v", st)
	}
	if !strings.Contains(st.LastError, "capability version 141 unsupported") {
		t.Fatalf("expected lastError to include lastControlError, got %q", st.LastError)
	}
	if st.LastControlError != gotCtrl {
		t.Fatalf("expected lastControlError=%q, got %q", gotCtrl, st.LastControlError)
	}
	if st.ClientCapVersion <= 0 {
		t.Fatalf("expected positive clientCapVersion, got %d", st.ClientCapVersion)
	}

	formatted := formatUpError(context.DeadlineExceeded, []string{"control plane unreachable"}, "noise: handshake failed")
	if !strings.Contains(formatted, "control plane unreachable") || !strings.Contains(formatted, "noise: handshake failed") {
		t.Fatalf("expected health and lastControlError in formatted up error, got %q", formatted)
	}
	joinedLogs := strings.Join(captured, "\n")
	if !strings.Contains(joinedLogs, "control_log") {
		t.Fatalf("expected control_log in captured logcat output, got %q", joinedLogs)
	}
	if strings.Contains(joinedLogs, "hskey-secret-abc") {
		t.Fatalf("captured logs leaked authKey: %q", joinedLogs)
	}
}

func TestEnsureAndroidSandboxEnvPreventsLogsDirPanic(t *testing.T) {
	envKeys := []string{
		"TS_LOGS_DIR",
		"TMPDIR",
		"HOME",
		"XDG_CONFIG_HOME",
		"XDG_CACHE_HOME",
		"XDG_DATA_HOME",
	}
	for _, k := range envKeys {
		t.Setenv(k, "")
	}

	stateDir := t.TempDir()
	if err := ensureAndroidSandboxEnv(stateDir); err != nil {
		t.Fatalf("ensureAndroidSandboxEnv failed: %v", err)
	}

	expectedLogsDir := filepath.Join(stateDir, "logs")
	if got := os.Getenv("TS_LOGS_DIR"); got != expectedLogsDir {
		t.Fatalf("expected TS_LOGS_DIR=%q, got %q", expectedLogsDir, got)
	}
	for _, tc := range []struct {
		key string
		rel string
	}{
		{"TMPDIR", "tmp"},
		{"HOME", "home"},
		{"XDG_CONFIG_HOME", "config"},
		{"XDG_CACHE_HOME", "cache"},
		{"XDG_DATA_HOME", "data"},
	} {
		want := filepath.Join(stateDir, tc.rel)
		if got := os.Getenv(tc.key); got != want {
			t.Fatalf("expected %s=%q, got %q", tc.key, want, got)
		}
		info, err := os.Stat(want)
		if err != nil || !info.IsDir() {
			t.Fatalf("expected sandbox subdir %q to exist as dir, err=%v", want, err)
		}
	}

	gotLogsDir := logpolicy.LogsDir(t.Logf)
	if gotLogsDir != expectedLogsDir {
		t.Fatalf("expected logpolicy.LogsDir()=%q, got %q", expectedLogsDir, gotLogsDir)
	}
}

func TestCAHotSwitchBypassesSystemCertPoolOnce(t *testing.T) {
	// Prime crypto/x509's process-wide sync.Once system roots pool before installing a brand new CA.
	_, _ = x509.SystemCertPool()

	caPEM, caCert, _, srvLeaf := generateTestCAAndServerCert(t, "control.hotswitch.internal")
	derSum := sha256.Sum256(caCert.Raw)
	caB64Url := base64.RawURLEncoding.EncodeToString(derSum[:])

	stateDir := t.TempDir()
	caPath := filepath.Join(stateDir, "ca.crt")
	if err := os.WriteFile(caPath, caPEM, 0o600); err != nil {
		t.Fatalf("write ca.crt: %v", err)
	}
	t.Setenv("SSL_CERT_FILE", "")

	cfg := tsnetConfig{
		StateDir:    stateDir,
		ControlHost: "control.hotswitch.internal",
		ControlPort: 8444,
		CACertPath:  caPath,
		CASha256:    caB64Url,
	}
	if err := cfg.normalizeAndValidate(); err != nil {
		t.Fatalf("normalize failed: %v", err)
	}
	if _, _, err := resolveAndInstallCA(context.Background(), cfg); err != nil {
		t.Fatalf("resolveAndInstallCA failed: %v", err)
	}

	// Verify that Tailscale's tlsdial.Config trusts the newly installed CA even after SystemCertPool sync.Once.
	tlsCfg := tlsdial.Config(nil, nil)
	if tlsCfg == nil || tlsCfg.VerifyConnection == nil {
		t.Fatalf("expected tlsdial.Config to provide VerifyConnection")
	}
	err := tlsCfg.VerifyConnection(tls.ConnectionState{
		ServerName:       "control.hotswitch.internal",
		PeerCertificates: []*x509.Certificate{srvLeaf, caCert},
	})
	if err != nil {
		t.Fatalf("expected tlsdial VerifyConnection to trust hot-switched private CA, got: %v", err)
	}
}
