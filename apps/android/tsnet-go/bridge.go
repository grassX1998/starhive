package tsnetbridge

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/netip"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"tailscale.com/tailcfg"
	"tailscale.com/tsnet"
)

const controlLogRingCapacity = 24

type controlLogCollector struct {
	mu               sync.Mutex
	ring             []string
	lastControlError string
}

func newControlLogCollector() *controlLogCollector {
	return &controlLogCollector{
		ring: make([]string, 0, controlLogRingCapacity),
	}
}

func isControlErrorLog(line string) bool {
	lower := strings.ToLower(line)
	if lower == "" {
		return false
	}
	// Skip benign status messages that mention nil errors.
	if strings.Contains(lower, "err=<nil>") || strings.Contains(lower, "error: nil") {
		return false
	}
	keywords := []string{
		"control:",
		"controlclient",
		"register",
		"mapresponse",
		"maprequest",
		"noise:",
		"x509:",
		"tls:",
		"certificate",
		"handshake",
		"capability",
		"preauth",
		"auth key",
		"authkey",
		"unauthorized",
		"forbidden",
		"invalid key",
		"expired",
		"status 4",
		"status 5",
		"http 4",
		"http 5",
		"connection refused",
		"i/o timeout",
		"no such host",
		"network is unreachable",
		"failed",
		"error",
	}
	for _, kw := range keywords {
		if strings.Contains(lower, kw) {
			return true
		}
	}
	return false
}

func (c *controlLogCollector) recordLog(format string, args ...any) {
	if c == nil {
		return
	}
	raw := fmt.Sprintf(format, args...)
	clean := sanitizeLogText(raw)
	if clean == "" {
		return
	}
	isErr := isControlErrorLog(clean)
	c.mu.Lock()
	if len(c.ring) >= controlLogRingCapacity {
		copy(c.ring, c.ring[1:])
		c.ring[len(c.ring)-1] = clean
	} else {
		c.ring = append(c.ring, clean)
	}
	if isErr {
		c.lastControlError = clean
	}
	c.mu.Unlock()
	if isErr {
		logError("control_log", clean)
	}
}

func (c *controlLogCollector) lastError() string {
	if c == nil {
		return ""
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.lastControlError
}

func sanitizeHealthList(items []string) []string {
	if len(items) == 0 {
		return nil
	}
	out := make([]string, 0, len(items))
	for _, item := range items {
		clean := sanitizeLogText(item)
		if clean != "" {
			out = append(out, clean)
		}
	}
	if len(out) == 0 {
		return nil
	}
	return out
}

func formatUpError(upErr error, health []string, lastControlErr string) string {
	baseErr := ""
	if upErr != nil {
		baseErr = sanitizeLogText(upErr.Error())
	}
	diagParts := make([]string, 0, 2)
	if len(health) > 0 {
		limit := len(health)
		if limit > 3 {
			limit = 3
		}
		diagParts = append(diagParts, strings.Join(health[:limit], "; "))
	}
	cleanCtrl := sanitizeLogText(lastControlErr)
	if cleanCtrl != "" && (len(diagParts) == 0 || !strings.Contains(diagParts[0], cleanCtrl)) {
		diagParts = append(diagParts, cleanCtrl)
	}
	if len(diagParts) == 0 {
		return baseErr
	}
	diag := strings.Join(diagParts, " | ")
	if baseErr == "" || strings.Contains(diag, baseErr) {
		return sanitizeLogText(diag)
	}
	return sanitizeLogText(fmt.Sprintf("%s (%s)", diag, baseErr))
}

type runtimeInstance struct {
	server       *tsnet.Server
	proxy        *localProxy
	cfg          tsnetConfig
	caCertPath   string
	state        string
	lastError    string
	logCollector *controlLogCollector
	opCtx        context.Context
	cancelUp     context.CancelFunc
	closed       bool
}

var (
	rtMu           sync.Mutex
	rt             *runtimeInstance
	tlsProxyMu     sync.Mutex
	globalTlsProxy *tlsProxy
)

func currentTsnetDialFunc() dialFunc {
	rtMu.Lock()
	inst := rt
	var srv *tsnet.Server
	if inst != nil && !inst.closed {
		srv = inst.server
	}
	rtMu.Unlock()
	if srv == nil {
		return nil
	}
	return srv.Dial
}

func closeTlsProxyIdleConns() {
	tlsProxyMu.Lock()
	p := globalTlsProxy
	tlsProxyMu.Unlock()
	if p != nil {
		p.closeIdleConnections()
	}
}

// EnsureTlsProxyJson lazily starts an authenticated loopback-only TLS terminating proxy
// on 127.0.0.1:0 backed by Go's native crypto/tls (Ed25519/ECDSA/RSA + strict SPKI pinning).
// Its lifecycle is independent of tsnet.Server so LAN/direct traffic works before tsnet starts.
func EnsureTlsProxyJson() (retJson string, retErr error) {
	defer recoverAsError("EnsureTlsProxyJson", &retErr)

	tlsProxyMu.Lock()
	p := globalTlsProxy
	if p == nil {
		started, err := startTlsProxy(currentTsnetDialFunc)
		if err != nil {
			tlsProxyMu.Unlock()
			logError("tls_proxy_start_failed", err.Error())
			return "", err
		}
		globalTlsProxy = started
		p = started
		info := p.info()
		logInfo("tls_proxy_ready", fmt.Sprintf("listening on %s:%d", info.Host, info.Port))
	}
	tlsProxyMu.Unlock()

	b, err := json.Marshal(p.info())
	if err != nil {
		return "", err
	}
	return string(b), nil
}

// StopTlsProxy idempotently shuts down the loopback TLS terminating proxy.
func StopTlsProxy() (retErr error) {
	defer recoverAsError("StopTlsProxy", &retErr)

	tlsProxyMu.Lock()
	p := globalTlsProxy
	globalTlsProxy = nil
	tlsProxyMu.Unlock()

	if p == nil {
		return nil
	}
	if err := p.close(); err != nil {
		logError("tls_proxy_stop_failed", err.Error())
		return err
	}
	logInfo("tls_proxy_stopped", "stopped loopback tls proxy")
	return nil
}

func recoverAsError(op string, retErr *error) {
	if r := recover(); r != nil {
		msg := sanitizeLogText(fmt.Sprintf("panic in %s: %v", op, r))
		logError(op+"_panic", msg)
		*retErr = errors.New(msg)
	}
}

func runServerUp(inst *runtimeInstance, upCtx context.Context, timeout time.Duration, upFn func(context.Context) error) {
	defer func() {
		if r := recover(); r != nil {
			msg := sanitizeLogText(fmt.Sprintf("panic in tsnet Up: %v", r))
			logError("up_panic", msg)
			rtMu.Lock()
			if rt == inst && !inst.closed {
				inst.state = "error"
				inst.lastError = msg
			}
			rtMu.Unlock()
		}
	}()

	timeoutCtx, cancel := context.WithTimeout(upCtx, timeout)
	defer cancel()
	upErr := upFn(timeoutCtx)

	var health []string
	var lastCtrlErr string
	if upErr != nil {
		if inst.logCollector != nil {
			lastCtrlErr = inst.logCollector.lastError()
		}
		if inst.server != nil {
			if lc, err := inst.server.LocalClient(); err == nil {
				stCtx, stCancel := context.WithTimeout(context.Background(), time.Second)
				st, stErr := lc.StatusWithoutPeers(stCtx)
				stCancel()
				if stErr == nil && st != nil {
					health = sanitizeHealthList(st.Health)
				}
			}
		}
	}

	rtMu.Lock()
	defer rtMu.Unlock()
	if rt != inst || inst.closed {
		return
	}
	if upErr != nil {
		inst.state = "error"
		inst.lastError = formatUpError(upErr, health, lastCtrlErr)
		logError("up_failed", inst.lastError)
		return
	}
	inst.state = "running"
	inst.lastError = ""
	logInfo("up_ready", fmt.Sprintf("tsnet connected host=%s", inst.cfg.ControlHost))
}

// ensureAndroidSandboxEnv creates app-private writable subdirectories under stateDir
// and exports TS_LOGS_DIR, TMPDIR, HOME, and XDG_* variables so Tailscale's
// logpolicy.LogsDir() and os.TempDir() never panic or fall back to read-only "/" / "/tmp"
// in Android Zygote-forked app sandboxes.
func ensureAndroidSandboxEnv(stateDir string) error {
	cleanState := filepath.Clean(strings.TrimSpace(stateDir))
	if cleanState == "" || cleanState == "." {
		return errors.New("stateDir is required for sandbox environment setup")
	}
	subdirs := []struct {
		envKey      string
		relDir      string
		alwaysForce bool
	}{
		{envKey: "TS_LOGS_DIR", relDir: "logs", alwaysForce: true},
		{envKey: "TMPDIR", relDir: "tmp"},
		{envKey: "HOME", relDir: "home"},
		{envKey: "XDG_CONFIG_HOME", relDir: "config"},
		{envKey: "XDG_CACHE_HOME", relDir: "cache"},
		{envKey: "XDG_DATA_HOME", relDir: "data"},
	}

	for _, item := range subdirs {
		targetDir := filepath.Join(cleanState, item.relDir)
		if err := os.MkdirAll(targetDir, 0o700); err != nil {
			return fmt.Errorf("failed to create sandbox dir %s: %w", item.relDir, err)
		}
		if item.alwaysForce || !isDirWritable(os.Getenv(item.envKey)) {
			if err := os.Setenv(item.envKey, targetDir); err != nil {
				return fmt.Errorf("failed to set %s: %w", item.envKey, err)
			}
		}
	}
	return nil
}

func isDirWritable(dir string) bool {
	trimmed := strings.TrimSpace(dir)
	if trimmed == "" || trimmed == "/" {
		return false
	}
	info, err := os.Stat(trimmed)
	if err != nil || !info.IsDir() {
		return false
	}
	probe, err := os.CreateTemp(trimmed, ".starhive-write-probe-*")
	if err != nil {
		return false
	}
	name := probe.Name()
	_ = probe.Close()
	_ = os.Remove(name)
	return true
}

// Start initializes and starts the embedded userspace tsnet.Server (zero VpnService)
// together with an authenticated loopback proxy on 127.0.0.1:0.
func Start(configJson string) (retErr error) {
	defer recoverAsError("Start", &retErr)

	cfg, err := parseAndValidateConfig(configJson)
	if err != nil {
		logError("start_invalid_config", err.Error())
		return err
	}
	logInfo("start", fmt.Sprintf("starting tsnet controlHost=%s controlPort=%d hostname=%s", cfg.ControlHost, cfg.ControlPort, cfg.Hostname))

	// Ensure Android sandbox directories & env vars (TS_LOGS_DIR/TMPDIR/HOME/XDG_*) are writable
	// before Tailscale's NewLocalBackend() evaluates logpolicy.LogsDir().
	if err := ensureAndroidSandboxEnv(cfg.StateDir); err != nil {
		logError("start_sandbox_env_failed", err.Error())
		return fmt.Errorf("failed to prepare sandbox environment: %w", err)
	}

	// Ensure Android 11+ SELinux-safe interface getter & private control host resolver are active.
	registerAndroidInterfaceGetter()
	installGlobalControlResolver()

	// Disable Tailscale telemetry log uploads on embedded Android clients.
	_ = os.Setenv("TS_NO_LOGS_NO_SUPPORT", "true")

	if cfg.ControlIP != "" {
		ip, err := netip.ParseAddr(cfg.ControlIP)
		if err != nil {
			logError("start_invalid_ip", err.Error())
			return fmt.Errorf("invalid controlIp: %w", err)
		}
		if err := globalControlResolver.setHost(cfg.ControlHost, ip); err != nil {
			logError("start_resolver_failed", err.Error())
			return err
		}
	}

	// Stop any previously running instance cleanly before starting a new one.
	if err := Stop(); err != nil {
		logError("start_stop_previous_failed", err.Error())
		return fmt.Errorf("failed to stop previous tsnet instance: %w", err)
	}

	initCtx, initCancel := context.WithTimeout(context.Background(), time.Duration(cfg.StartupTimeoutMs)*time.Millisecond)
	defer initCancel()

	caPath, _, err := resolveAndInstallCA(initCtx, cfg)
	if err != nil {
		logError("start_ca_failed", err.Error())
		return fmt.Errorf("CA trust setup failed: %w", err)
	}

	collector := newControlLogCollector()
	srv := &tsnet.Server{
		Dir:        cfg.StateDir,
		Hostname:   cfg.Hostname,
		ControlURL: cfg.ControlURL,
		AuthKey:    cfg.AuthKey,
		Ephemeral:  cfg.Ephemeral,
		Logf:       collector.recordLog,
		UserLogf:   collector.recordLog,
	}

	if err := srv.Start(); err != nil {
		_ = srv.Close()
		logError("start_server_failed", err.Error())
		return fmt.Errorf("failed to start tsnet server: %w", err)
	}

	proxy, err := startLocalProxy(srv.Dial)
	if err != nil {
		_ = srv.Close()
		logError("start_proxy_failed", err.Error())
		return fmt.Errorf("failed to start local loopback proxy: %w", err)
	}

	upCtx, upCancel := context.WithCancel(context.Background())
	inst := &runtimeInstance{
		server:       srv,
		proxy:        proxy,
		cfg:          cfg,
		caCertPath:   caPath,
		state:        "starting",
		logCollector: collector,
		opCtx:        upCtx,
		cancelUp:     upCancel,
	}

	rtMu.Lock()
	rt = inst
	rtMu.Unlock()

	go runServerUp(inst, upCtx, time.Duration(cfg.StartupTimeoutMs)*time.Millisecond, func(ctx context.Context) error {
		_, upErr := srv.Up(ctx)
		return upErr
	})

	return nil
}

// Stop shuts down the loopback proxy and tsnet.Server idempotently.
func Stop() (retErr error) {
	defer recoverAsError("Stop", &retErr)

	rtMu.Lock()
	inst := rt
	if inst != nil {
		inst.closed = true
	}
	rt = nil
	rtMu.Unlock()

	closeTlsProxyIdleConns()

	if inst == nil {
		return nil
	}
	if inst.cancelUp != nil {
		inst.cancelUp()
	}

	var errs []error
	if inst.proxy != nil {
		if err := inst.proxy.close(); err != nil {
			errs = append(errs, err)
		}
	}
	if inst.server != nil {
		if err := inst.server.Close(); err != nil {
			errs = append(errs, err)
		}
	}
	if err := errors.Join(errs...); err != nil {
		logError("stop_failed", err.Error())
		return err
	}
	logInfo("stop", "stopped tsnet instance")
	return nil
}

// Rebind triggers an immediate Tailscale socket rebind & STUN/DERP re-probe on network roaming.
func Rebind() (retErr error) {
	defer recoverAsError("Rebind", &retErr)

	rtMu.Lock()
	inst := rt
	var srv *tsnet.Server
	var baseCtx context.Context
	if inst != nil && !inst.closed {
		srv = inst.server
		baseCtx = inst.opCtx
	}
	rtMu.Unlock()

	if srv == nil {
		return errors.New("tsnet server is not running")
	}
	if baseCtx == nil {
		baseCtx = context.Background()
	}
	lc, err := srv.LocalClient()
	if err != nil {
		logError("rebind_localclient_failed", err.Error())
		return fmt.Errorf("failed to acquire tsnet local client: %w", err)
	}
	ctx, cancel := context.WithTimeout(baseCtx, 5*time.Second)
	defer cancel()
	if err := lc.DebugAction(ctx, "rebind"); err != nil {
		logError("rebind_failed", err.Error())
		return fmt.Errorf("tsnet rebind failed: %w", err)
	}
	closeTlsProxyIdleConns()
	return nil
}

// NotifyNetworkChanged is a semantic alias for Rebind() intended for Android ConnectivityManager callbacks.
func NotifyNetworkChanged() (retErr error) {
	defer recoverAsError("NotifyNetworkChanged", &retErr)
	closeTlsProxyIdleConns()
	return Rebind()
}

// StatusJson returns a JSON snapshot of the embedded tsnet engine, loopback proxy, and Tailnet IPs.
func StatusJson() (retJson string) {
	defer func() {
		if r := recover(); r != nil {
			msg := sanitizeLogText(fmt.Sprintf("panic in StatusJson: %v", r))
			logError("status_panic", msg)
			rtMu.Lock()
			if rt != nil && !rt.closed {
				rt.state = "error"
				rt.lastError = msg
			}
			rtMu.Unlock()
			b, _ := json.Marshal(tsnetStatus{
				Running:   false,
				State:     "error",
				LastError: msg,
			})
			retJson = string(b)
		}
	}()

	rtMu.Lock()
	inst := rt
	if inst == nil || inst.closed {
		rtMu.Unlock()
		b, _ := json.Marshal(tsnetStatus{
			Running:          false,
			State:            "stopped",
			ClientCapVersion: int(tailcfg.CurrentCapabilityVersion),
		})
		return string(b)
	}
	status := tsnetStatus{
		Running:          true,
		State:            inst.state,
		ControlURL:       inst.cfg.ControlURL,
		CACertPath:       inst.caCertPath,
		LastError:        inst.lastError,
		LastControlError: inst.logCollector.lastError(),
		ClientCapVersion: int(tailcfg.CurrentCapabilityVersion),
	}
	if inst.proxy != nil {
		status.ProxyHost, status.ProxyPort = inst.proxy.addr()
		status.ProxyUser, status.ProxyPassword = inst.proxy.credentials()
	}
	srv := inst.server
	baseCtx := inst.opCtx
	rtMu.Unlock()

	if srv != nil {
		if baseCtx == nil {
			baseCtx = context.Background()
		}
		ip4, ip6 := srv.TailscaleIPs()
		var ips []string
		if ip4.IsValid() {
			ips = append(ips, ip4.String())
			status.TailnetIP = ip4.String()
		}
		if ip6.IsValid() {
			ips = append(ips, ip6.String())
			if status.TailnetIP == "" {
				status.TailnetIP = ip6.String()
			}
		}
		status.TailnetIPs = ips

		if lc, err := srv.LocalClient(); err == nil {
			ctx, cancel := context.WithTimeout(baseCtx, 2*time.Second)
			st, stErr := lc.StatusWithoutPeers(ctx)
			cancel()
			if stErr == nil && st != nil {
				status.BackendState = st.BackendState
				status.Health = sanitizeHealthList(st.Health)
				if st.BackendState == "Running" && status.State == "starting" {
					status.State = "running"
				}
			}
		}
	}

	b, _ := json.Marshal(status)
	return string(b)
}
