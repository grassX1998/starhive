package tsnetbridge

import (
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"sync"

	"tailscale.com/net/netmon"
)

// androidInterfaceDescriptor allows Kotlin (via ConnectivityManager/NetworkInterface)
// to optionally push active interface metadata when Android 11+ SELinux blocks netlink.
type androidInterfaceDescriptor struct {
	Name  string   `json:"name"`
	Index int      `json:"index"`
	MTU   int      `json:"mtu"`
	Up    bool     `json:"up"`
	Addrs []string `json:"addrs"`
}

var (
	netmonMu           sync.RWMutex
	injectedInterfaces []netmon.Interface
	systemNetIfacesFn  = net.Interfaces
	registerNetmonOnce sync.Once
)

func init() {
	registerAndroidInterfaceGetter()
}

// registerAndroidInterfaceGetter installs a safe netmon interface getter that
// avoids Android 11+ (targetSdk 35) SELinux "netlinkrib: permission denied" crashes.
func registerAndroidInterfaceGetter() {
	registerNetmonOnce.Do(func() {
		netmon.RegisterInterfaceGetter(safeGetInterfaces)
	})
}

// SetInterfacesJson optionally updates the fallback interface snapshot from Kotlin.
// Passing an empty string or "[]" clears injected interfaces and reverts to the synthetic fallback.
func SetInterfacesJson(interfacesJson string) (retErr error) {
	defer recoverAsError("SetInterfacesJson", &retErr)

	trimmed := string([]byte(interfacesJson))
	if trimmed == "" || trimmed == "[]" {
		netmonMu.Lock()
		injectedInterfaces = nil
		netmonMu.Unlock()
		return nil
	}

	var descs []androidInterfaceDescriptor
	if err := json.Unmarshal([]byte(trimmed), &descs); err != nil {
		return fmt.Errorf("invalid interfaces JSON: %w", err)
	}

	built := make([]netmon.Interface, 0, len(descs))
	for i, d := range descs {
		if d.Name == "" {
			continue
		}
		idx := d.Index
		if idx <= 0 {
			idx = i + 1
		}
		mtu := d.MTU
		if mtu <= 0 {
			mtu = 1500
		}
		flags := net.FlagBroadcast | net.FlagMulticast
		if d.Up {
			flags |= net.FlagUp | net.FlagRunning
		}
		if d.Name == "lo" {
			flags = net.FlagUp | net.FlagLoopback | net.FlagRunning
		}
		altAddrs := make([]net.Addr, 0, len(d.Addrs))
		for _, cidr := range d.Addrs {
			ip, ipNet, err := net.ParseCIDR(cidr)
			if err != nil {
				parsed := net.ParseIP(cidr)
				if parsed == nil {
					continue
				}
				mask := net.CIDRMask(32, 32)
				if parsed.To4() == nil {
					mask = net.CIDRMask(128, 128)
				}
				altAddrs = append(altAddrs, &net.IPNet{IP: parsed, Mask: mask})
				continue
			}
			altAddrs = append(altAddrs, &net.IPNet{IP: ip, Mask: ipNet.Mask})
		}
		built = append(built, netmon.Interface{
			Interface: &net.Interface{
				Index: idx,
				MTU:   mtu,
				Name:  d.Name,
				Flags: flags,
			},
			AltAddrs: altAddrs,
		})
	}

	netmonMu.Lock()
	injectedInterfaces = built
	netmonMu.Unlock()
	return nil
}

func safeGetInterfaces() ([]netmon.Interface, error) {
	netmonMu.RLock()
	fn := systemNetIfacesFn
	custom := injectedInterfaces
	netmonMu.RUnlock()

	if len(custom) > 0 {
		out := make([]netmon.Interface, len(custom))
		copy(out, custom)
		return out, nil
	}

	if fn != nil {
		ifaces, err := fn()
		if err == nil && len(ifaces) > 0 {
			out := make([]netmon.Interface, 0, len(ifaces))
			for i := range ifaces {
				iface := ifaces[i]
				// On Android 11+, net.Interfaces() may succeed on some OEMs while iface.Addrs()
				// fails with netlinkrib permission denied. Probe Addrs() safely.
				addrs, addrErr := iface.Addrs()
				if addrErr != nil {
					continue
				}
				out = append(out, netmon.Interface{
					Interface: &iface,
					AltAddrs:  addrs,
				})
			}
			if len(out) > 0 {
				return out, nil
			}
		}
	}

	// Android 11+ SELinux blocks NETLINK_ROUTE (netlinkrib: permission denied).
	// Return a minimal, valid interface set so netmon/magicsock remain healthy without VpnService.
	return defaultAndroidFallbackInterfaces(), nil
}

func defaultAndroidFallbackInterfaces() []netmon.Interface {
	return []netmon.Interface{
		{
			Interface: &net.Interface{
				Index: 1,
				MTU:   65536,
				Name:  "lo",
				Flags: net.FlagUp | net.FlagLoopback | net.FlagRunning,
			},
			AltAddrs: []net.Addr{
				&net.IPNet{IP: net.IPv4(127, 0, 0, 1), Mask: net.CIDRMask(8, 32)},
			},
		},
		{
			Interface: &net.Interface{
				Index: 2,
				MTU:   1500,
				Name:  "wlan0",
				Flags: net.FlagUp | net.FlagBroadcast | net.FlagRunning | net.FlagMulticast,
			},
			AltAddrs: []net.Addr{
				&net.IPNet{IP: net.IPv4(192, 0, 2, 1), Mask: net.CIDRMask(24, 32)},
			},
		},
	}
}

var errNetlinkDenied = errors.New("route ip+net: netlinkrib: permission denied")
