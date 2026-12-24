# Agent panel renderers: Tern Surface, ReactLynx and native controls

> Research note for rfcclub/anima#1147. Findings are published for rfcclub/reflex#26.
> Fixtures follow rfcclub/anima#1146 and rfcclub/garden-hub#170. Research only: no framework
> migration, no change to installed apps, no renderer dependency in the ANIMA runtime or the
> Garden Hub server.

## Status: what was and was not done

| Item | Result |
| --- | --- |
| Tern Surface build and render on macOS arm64 | Done, measured below |
| Status card, blocked-work table, Open session action in Tern Surface | Done (offscreen render, DOM checked) |
| Invalid snapshot behaviour in Tern Surface | Partly done (bad JSON prop, unknown kind) |
| Lynx bundle build and render | **Not done.** Needs the Lynx toolchain and a trusted bundle build; not attempted |
| Isolated Windows harness (HWND vs WinUI 3: focus, DPI, resize, transparency, click-through) | **Blocked.** No Windows host in this run. Source reading only |
| Mac NSView and web integration | **Not done.** Gaps listed, not tested |
| Cold start, memory, package delta, update latency, input, disconnect, reload, stale target, keyboard | Only the numbers in "Measured" exist. The rest is **not measured** |
| Native-controls variant | Not built. Compared on paper only |

No number below was measured on Windows. Treat Windows rows as open.

## Pinned revisions

| Project | Revision | License |
| --- | --- | --- |
| stencil-hq/tern (contains `app/tern-surface`, `stencil-term`, `stencil-ui`) | `1855c237fa3314467720d03925a5dffa8228f398` | MIT |
| stencil-hq/tern-sdk | `a8267a4291ec2260737c8a7681c4fc301a3e6930` | not checked |
| lynx-family/lynx | `1b776e71bed3e0e32e66572984f7bf20f28d4864` (latest release tag at the time: 4.3.0) | Apache-2.0 |

## Reproduce the Tern Surface build

```
git clone --depth 1 https://github.com/stencil-hq/tern.git && cd tern
git checkout 1855c237fa3314467720d03925a5dffa8228f398
# rust-toolchain.toml pins nightly-2026-12-13; rustup installs it on first cargo call
cargo build --release -p tern-surface --example surface-render
./target/release/examples/surface-render --out out --dom panel.html
```

`panel.html` uses the example's HTML input language, one node per element:

```
<meta name="width" content="480">
<sf-card id="status" head="Workers" tone="accent"><sf-text id="sum">2 running, 2 blocked, 1 finished</sf-text></sf-card>
<sf-table id="blocked" :cols='[{"id":"item","head":"Item"},{"id":"by","head":"Blocked by"},{"id":"own","head":"Owner"}]'
          :rows='[{"id":"r0","cells":["issue-101","review","agent-a"]},{"id":"r1","cells":["issue-102","ci","agent-b"]}]'></sf-table>
<sf-button id="open" text="Open session" variant="primary" :actions='{"click":"open-session"}'></sf-button>
```

The fixture is synthetic: no real issue, agent or session data.

## Measured (Tern Surface, macOS 26.4, arm64)

| Metric | Value |
| --- | --- |
| Clean release build of the example | 13 min 45 s, 463 crates compiled |
| Build output directory | 4.4 GB |
| Example binary | 90,183,808 bytes (about 86 MiB) |
| Render of one panel, both themes, to PNG (process wall time) | about 6.1 s (one run, includes GPU-less offscreen setup) |
| Peak resident memory of that process | 113,836,032 bytes (about 109 MiB) |
| Render output | two PNGs of 22 to 24 KB |

These are one run on one machine. They are a bound on what an embedded renderer costs, not a
tuned figure. The 6 s is a CLI that starts, renders twice and exits, so it is not a cold-start
number for a resident panel.

## Findings

### Tern Surface (upstream `tern-surface`)

- It renders the whole TSP v1 kind list: the hello reply lists `card`, `table`, `button`, `list`,
  `badge`, `menu`, `tabs`, `nav`, `questions` and more (83 kinds). The subset needed here is
  `card`, `text`, `table`, `button`.
- The panel rendered. The status card, the table (`aria-rowcount="3"`, header plus two rows) and
  the primary button appeared in the DOM. Table row text is mounted lazily after layout, so a DOM
  dump taken before fit shows empty rows. A test must wait for a fitted frame.
- Open session maps to a `button` with `actions.click`. Tern reports it as an `action` event
  carrying the action name. The host must resolve the name to a session, recheck the current
  session, revision and grants, and treat a render as no authority.
- Dependencies are not small. `app/tern-surface/Cargo.toml` lists about 40 workspace crates
  (`stencil-ui`, `stencil-term`, `stencil-webview`, `stencil-media`, `stencil-markdown`,
  `stencil-tex`, `stencil-highlight`, `tiny-skia` and others) plus a vendored set. It is a Rust
  library bound to an in-process `stencil-ui` document and a host that supplies a frame loop,
  clipboard, links and run hooks. There is no stable C or WinUI embedding API in the crate docs.
  A host needs an adapter written in Rust or behind a C ABI.
- Toolchain: nightly Rust pinned to a date. A host that cannot take a nightly pin cannot build it.
- Bad input does not crash. A malformed JSON prop and an unknown tag are reported on stderr with
  the node and prop named. The renderer reported them but still exited 0 in the one run with a
  bad prop; the documented non-zero exit on rejected ops was **not** reproduced and needs a
  re-check before relying on it as a gate.

### Lynx (trusted bundle)

- Not run. From source reading only: `explorer/windows/lynx_explorer/lynx_window.cc` registers a
  window class with `CS_HREDRAW | CS_VREDRAW`, a null background brush, a `WndProc`, DPI helpers
  (`dpi_utils_win32`) and a scale helper that multiplies logical sizes by a scale factor. A
  bundle is read from a fixed `resources/homepage/main.lynx.bundle` path or fetched through a
  resource fetcher. The window owns a `LynxNativeView`.
- Required adapters (unbuilt): a TSP-to-component mapping (card, text, table, button), a host
  bridge for the action event, a bundle signing or pinning step, and a loader that only accepts
  bundles shipped with the host.
- Rule for all options: never load a script or bundle that an agent supplied. The Lynx bundle
  and the Tern sheets are host-owned build artifacts. Agent output stays data (TSP nodes).

### Windows harness (blocked)

The comparison of an HWND child window against WinUI 3 was not run. Questions that remain open,
with the reason each matters:

| Area | Open question |
| --- | --- |
| Focus | Does keyboard focus move between WinUI 3 controls and the HWND child both ways? |
| DPI | Does a per-monitor DPI change reach the HWND child and re-scale it? |
| Resize | Does a resize flicker or lag between the XAML island and the HWND? |
| Transparency | An HWND child does not blend with a transparent XAML window (airspace). Likely a negative result. |
| Click-through | Can pixels outside the controls pass clicks through, while the middle-right launcher, floating top menu and optional solid thread view keep their hit areas? |

The harness should be an isolated project, outside the host release path, run on a Windows
machine. Until it runs, the airspace and transparency issues make an HWND-hosted panel a risk for
the floating launcher and menu.

### Mac NSView and web gaps (not tested)

- Tern Surface is a Rust renderer with its own GPU-less raster path in the example. An NSView
  host would need a layer that draws its frames into a view and forwards pointer and key events.
- The web has no listed target in `tern-surface`'s own crate list (it uses `stencil-webview`
  for embedded pages, not as a web renderer). Lynx has a web runtime, which was not checked.

## Comparison

| | Existing host controls | Tern Surface | Lynx bundle |
| --- | --- | --- | --- |
| Status card, table, action | yes, per host | yes, measured | unbuilt |
| Adds a renderer dependency | no | large (Rust nightly, about 40 crates, 90 MB binary) | medium (Lynx engine, toolchain) |
| Needs adapter | TSP node to control mapping | Rust or C ABI embed | component mapping and bridge |
| Agent code executes | no | no (data only) | no, if bundles are host-built only |
| Windows verified | no | no | no |

## Recommendation

1. **Native subset per host.** Implement the four kinds (card, text, table, button) with each
   host's own controls, driven by the validated TSP snapshot. It keeps dependencies out and keeps
   focus, DPI, transparency and click-through under the host's control.
2. **Reuse Tern Surface only where a host already ships Rust and needs more kinds**, and only
   after a Windows and macOS embedding spike. Its size and nightly pin are the cost.
3. **Do not choose Lynx** until a trusted bundle is built and the Windows harness runs. No
   evidence either way yet.
4. In every case keep the renderer out of the ANIMA runtime and out of the Garden Hub server.
   They produce and validate snapshots only. Renderers live in each host app.
5. Treat this as incomplete: run the Windows harness, build a Lynx bundle, and measure update
   latency, disconnect, reload, stale target, invalid snapshot and keyboard navigation before a
   final choice.
