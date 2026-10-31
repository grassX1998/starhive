# starhive candidate profile (WP05 / oracle-plan §5.1)

A **separate** control profile for exercising the v2 device/broker path without
touching the default profile. It owns:

- its own store home (`STARHIVE_CANDIDATE_HOME`, default
  `~/.local/share/starhive-candidate`) and therefore its own SQLite database,
  PKI and audit history;
- its own device identity (`dev_starhive_candidate`), so pending candidates can
  never be mistaken for the default `dev_starhive_desktop`;
- the same transport port (`8791`) on loopback only — only one control process
  may bind it at a time; stop the default control before starting the candidate.

The default `profiles/default` behaviour is unchanged; this directory is a
template that is loaded explicitly:

```sh
STARHIVE_HOME="$HOME/.local/share/starhive-candidate" \
STARHIVE_CANDIDATE_TOKEN=... \
STARHIVE_CANDIDATE_RELEASE="$PWD/.tmp/release-candidate" \
STARHIVE_CANDIDATE_CONTROL_URL=wss://10.156.217.13:8790/node \
STARHIVE_CANDIDATE_CONTROL_SPKI=<sha256> \
pnpm dsh --profile profiles/candidate ...
```

Deployment is **not** performed by this profile on its own: WP11 runs
`scripts/m5-deploy-assert.mjs --target local` first and only then a real target.
`sshBootstrapMode: ssh` requires a packed release directory with `manifest.json`
(see `scripts/m5-deploy-assert.mjs` for the packer invocation).

## Password (four-element) enrollment

The candidate profile is the runnable form of the product registration path
(`devices/enroll {host, port, username, password}`). It requires the system
`sshpass` binary (package manager, never npm) on the control host. Password
targets use control's own TOFU known_hosts at `<pki>/device-hostkeys` (0600) and
an AES-256-GCM credential key at `<pki>/device-cred.key` (0600, created on first
use); neither file is shared with `~/.ssh`. A missing/corrupt credential key
fails closed and is never silently recreated. `sshTargets` above remain an
internal seam for passwordless acceptance runs (`devices/enroll-ref`) and are
not the product surface.

