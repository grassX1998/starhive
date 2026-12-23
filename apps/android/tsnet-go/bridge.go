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
	cancelUp   context.CancelFunc
}

var (
	rtMu sync.Mutex
	rt   *runtimeInstance
)

// Start initializes and starts the embedded userspace tsnet.Server (zero VpnService)
// together with an authenticated loopback proxy on 127.0.0.1:0.
func Start(configJson string) error {
	cfg, err := parseAndValidateConfig(configJson)
	if err != nil {
		return err
	}

	// Ensure Android 11+ SELinux-safe interface getter & private control host resolver are active.
	registerAndroidInterfaceGetter()
	installGlobalControlResolver()

	// Disable Tailscale telemetry log uploads on embedded Android clients.
	_ = os.Setenv("TS_NO_LOGS_NO_SUPPORT", "true")

	if cfg.ControlIP != "" {
		ip, err := netip.ParseAddr(cfg.ControlIP)
		if err != nil {
			return fmt.Errorf("invalid controlIp: %w", err)
		}
		if err := globalControlResolver.setHost(cfg.ControlHost, ip); err != nil {
			return err
		}
	}

	// Stop any previously running instance cleanly before starting a new one.
	if err := Stop(); err != nil {
		return fmt.Errorf("failed to stop previous tsnet instance: %w", err)
	}

	initCtx, initCancel := context.WithTimeout(context.Background(), time.Duration(cfg.StartupTimeoutMs)*time.Millisecond)
	defer initCancel()

	caPath, _, err := resolveAndInstallCA(initCtx, cfg)
	if err != nil {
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
		return fmt.Errorf("failed to start tsnet server: %w", err)
	}

	proxy, err := startLocalProxy(srv.Dial)
	if err != nil {
		_ = srv.Close()
		return fmt.Errorf("failed to start local loopback proxy: %w", err)
	}

	upCtx, upCancel := context.WithCancel(context.Background())
	inst := &runtimeInstance{
		server:     srv,
		proxy:      proxy,
		cfg:        cfg,
		caCertPath: caPath,
		state:      "starting",
		cancelUp:   upCancel,
	}

	rtMu.Lock()
	rt = inst
	rtMu.Unlock()

	go func() {
		timeoutCtx, cancel := context.WithTimeout(upCtx, time.Duration(cfg.StartupTimeoutMs)*time.Millisecond)
		defer cancel()
		_, upErr := srv.Up(timeoutCtx)
		rtMu.Lock()
		defer rtMu.Unlock()
		if rt != inst {
			return
		}
		if upErr != nil {
			inst.state = "error"
			inst.lastError = upErr.Error()
			return
		}
		inst.state = "running"
		inst.lastError = ""
	}()

	return nil
}

// Stop shuts down the loopback proxy and tsnet.Server idempotently.
func Stop() error {
	rtMu.Lock()
	inst := rt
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
	return errors.Join(errs...)
}

// Rebind triggers an immediate Tailscale socket rebind & STUN/DERP re-probe on network roaming.
func Rebind() error {
	rtMu.Lock()
	inst := rt
	rtMu.Unlock()

	if inst == nil || inst.server == nil {
		return errors.New("tsnet server is not running")
	}
	lc, err := inst.server.LocalClient()
	if err != nil {
		return fmt.Errorf("failed to acquire tsnet local client: %w", err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	if err := lc.DebugAction(ctx, "rebind"); err != nil {
		return fmt.Errorf("tsnet rebind failed: %w", err)
	}
	return nil
}

// NotifyNetworkChanged is a semantic alias for Rebind() intended for Android ConnectivityManager callbacks.
func NotifyNetworkChanged() error {
	return Rebind()
}

// StatusJson returns a JSON snapshot of the embedded tsnet engine, loopback proxy, and Tailnet IPs.
func StatusJson() string {
	rtMu.Lock()
	inst := rt
	if inst == nil {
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
	rtMu.Unlock()

	if srv != nil {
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
			ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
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
