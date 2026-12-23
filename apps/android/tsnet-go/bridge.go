package tsnetbridge

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/netip"
	"os"
	"sync"
	"time"

	"tailscale.com/tsnet"
)

type runtimeInstance struct {
	server     *tsnet.Server
	proxy      *localProxy
	cfg        tsnetConfig
	caCertPath string
	state      string
	lastError  string
	opCtx      context.Context
	cancelUp   context.CancelFunc
	closed     bool
}

var (
	rtMu sync.Mutex
	rt   *runtimeInstance
)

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

	rtMu.Lock()
	defer rtMu.Unlock()
	if rt != inst || inst.closed {
		return
	}
	if upErr != nil {
		inst.state = "error"
		inst.lastError = sanitizeLogText(upErr.Error())
		logError("up_failed", inst.lastError)
		return
	}
	inst.state = "running"
	inst.lastError = ""
	logInfo("up_ready", fmt.Sprintf("tsnet connected host=%s", inst.cfg.ControlHost))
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

	srv := &tsnet.Server{
		Dir:        cfg.StateDir,
		Hostname:   cfg.Hostname,
		ControlURL: cfg.ControlURL,
		AuthKey:    cfg.AuthKey,
		Ephemeral:  cfg.Ephemeral,
		Logf:       func(string, ...any) {},
		UserLogf:   func(string, ...any) {},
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
		server:     srv,
		proxy:      proxy,
		cfg:        cfg,
		caCertPath: caPath,
		state:      "starting",
		opCtx:      upCtx,
		cancelUp:   upCancel,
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
	return nil
}

// NotifyNetworkChanged is a semantic alias for Rebind() intended for Android ConnectivityManager callbacks.
func NotifyNetworkChanged() (retErr error) {
	defer recoverAsError("NotifyNetworkChanged", &retErr)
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
		b, _ := json.Marshal(tsnetStatus{Running: false, State: "stopped"})
		return string(b)
	}
	status := tsnetStatus{
		Running:    true,
		State:      inst.state,
		ControlURL: inst.cfg.ControlURL,
		CACertPath: inst.caCertPath,
		LastError:  inst.lastError,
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
				if st.BackendState == "Running" && status.State == "starting" {
					status.State = "running"
				}
			}
		}
	}

	b, _ := json.Marshal(status)
	return string(b)
}
