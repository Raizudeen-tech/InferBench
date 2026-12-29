# Developer guide

## Build from source

Install stable Rust with Cargo, a C compiler and platform linker, Node.js 22.18+ and pnpm. On Linux, install the OpenSSL development headers and pkg-config. On Windows with MSVC, install the Visual Studio C++ build tools and Windows SDK.

From the repository root, build the UI first. Rust embeds the generated JavaScript and CSS from `ui/dist` into the executable. Repeat the UI build whenever you change the frontend.

```sh
pnpm --dir ui install --frozen-lockfile
pnpm --dir ui run build
cargo build --release --locked
```

Then [start the dashboard](../README.md#start-the-dashboard) using the command for your platform.

### Check the build

After building the UI, run the following from the repository root.

```powershell
cargo test --locked
cargo build --locked
node --test tests/metrics.test.js tests/runner.test.js tests/studio.test.js tests/issues.test.js tests/agent.test.js tests/commands.test.js tests/experiments.test.js tests/protocols.test.js tests/sessions.test.js tests/suite.test.js tests/guides.test.js tests/gateway.test.js
```

The Node integration tests use temporary data and loopback fixtures. They use the debug executable by default. Set `INFERBENCH_BIN` to test another binary. No model or external API is needed.

For a release, build with `cargo build --release --locked --features portable-tls` and run `pwsh -File scripts/package.ps1`. This bundles SQLite and vendors OpenSSL on Linux. The workflow tests the four host builds and the Linux x64 Docker image, packages their binaries and installers into `target/packages`, and creates a draft GitHub Release on a matching version tag such as `v0.4.0`.

The Windows runner uses Inno Setup 6 to install, check and uninstall the per-user package. Ubuntu builds DEB and RPM packages and tests the extracted payloads. Each Mac runner tests a local Homebrew formula against its own archive. The release job generates the final formula from the verified archive hashes. Copy the verified release asset `inferbench.rb` into `Formula/` on the default branch when publishing the tap update.

### Refresh the bundled Windows x64 package

After building the UI, run these commands from the repository root in a new Windows x64 PowerShell session with the MSVC Rust toolchain. The explicit target keeps the statically linked executable separate from regular builds.

```powershell
$env:RUSTFLAGS = "-C target-feature=+crt-static --remap-path-prefix=$HOME=/build -C link-arg=/PDBALTPATH:%_PDB%"
cargo build --target x86_64-pc-windows-msvc --release --locked --features portable-tls
if ($LASTEXITCODE -eq 0) { powershell.exe -NoProfile -ExecutionPolicy RemoteSigned -File .\scripts\package.ps1 -RepositoryWindows }
```

Update the ZIP and its `.sha256` file in `portable/` together. The package is a snapshot. Rebuild it to include later source changes.
