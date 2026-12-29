# Simpler gateway setup in InferBench Studio

Enable the local gateway once in Studio and let it run quietly in the background on Windows, macOS and Linux. Start it automatically at system boot, before anyone signs in. Apps can keep using it when Studio closes.

## In scope

- **Start from Studio.** Let the user enable the gateway without running a command or entering a management port or token.
- **Run silently.** Start and run the gateway without opening a terminal window, even briefly, on each supported desktop operating system.
- **Keep serving apps.** Run the gateway in a separate background process that Studio manages. Closing the browser or stopping Studio must leave active streams and new requests working.
- **Reconnect automatically.** When Studio reopens, reconnect to the same gateway without restarting it or asking for credentials.
- **Start at system boot.** Register one independent gateway on the computer with administrator approval. Keep boot startup enabled until explicitly disabled.

## Why the gateway runs separately today

The original design lets applications keep sending requests when someone stops Studio. The [standalone setup](gateway.md#connect-to-an-existing-gateway) requires a second terminal and asks the user to copy management details into Studio.

Applications use a different address, usually `http://127.0.0.1:8090/v1`, and their own client keys. Studio can handle management details internally while keeping the application address stable. A new installation still needs a route to a model and a client key before an app can send requests.

## Background operation

| User action | Expected result |
| --- | --- |
| Enable Gateway in Studio | The gateway starts in the background. No command window opens. |
| Close the browser or quit the Studio server | Apps keep using the same address. Requests already in progress continue. |
| Reopen Studio | Studio shows the running gateway and its traffic. Only one gateway owns the data directory. |

On Windows, macOS and Linux, verify this with an app streaming a response from a local test model. Stop Studio during the stream, send a second request and reopen Studio. Both requests should finish and Studio should reconnect to the original process.

The [agent worker](../src/agent/worker.rs) already starts a separate process and waits for it to report readiness. The gateway needs its own checks for silent startup and continued operation on each platform. The [Windows Studio launcher](../Start-InferBench.cmd) currently uses a visible terminal. The change targets Gateway. Studio can keep its existing launcher.

### Startup on each platform

Use a Windows startup task, a macOS LaunchDaemon or a Linux systemd service. Install and start it from Studio after the user approves the system prompt. Keep the inference address stable and report startup failures in Studio. An unavailable provider can still prevent inference even if the gateway is running.

### Restoring a working gateway

The [current command](../src/gateway/mod.rs) looks for `runs/gateway` relative to its working folder. Use a stable absolute path for the managed instance so restarting from a different folder finds the same routes, client keys and limits. Check that an upgrade or a moved portable copy does not silently create a fresh gateway.

Provider keys set only in a terminal may be missing when the user signs in. The [request handler](../src/gateway/proxy.rs) returns an error when it cannot find a required key. Verify that a configured client can use a test route after a reboot with Studio closed. If a provider key is missing, identify the affected route in Studio without showing the secret.

## Gateway controls

Show **Enable Gateway** on first use. Once the gateway starts, show its status and the address apps should use. If there are no routes, offer **Add route** and then **Create client key**. Otherwise, open the existing overview. Keep **Connect to existing gateway** under advanced settings for people who run their own gateway.

Show the boot setting and separate stop, restart and disable controls. Stopping or restarting can interrupt active requests. Disabling removes automatic startup and retains the configuration.

### Access and ownership

The [gateway startup code](../src/gateway/mod.rs) separates app traffic from management and limits each data directory to one running gateway. Studio only stops the operating system task it registered. Independently launched gateways stay under their owner's control.

Keep the [Studio request checks](../src/server.rs) and verify that the connecting local process belongs to the Studio user before allowing managed access. Keep provider credentials in the service environment and management credentials out of the browser. The initial scope retains manual connections for existing gateways.

## Verification

The [managed gateway test](../src/gateway/service/tests.rs) launches the gateway as a separate process, closes Studio during a stream and checks a second request. It also checks owner access, automatic reconnection, management credential rotation and client access after a gateway restart.

The [platform setup guide](gateway.md#operating-system-requirements) lists each boot entry and data directory. The remaining platform check is to enable the service on each operating system, reboot and verify that a client can connect before sign-in. Confirm that no terminal appears, then stop and disable the service from Studio and verify the next reboot leaves it off.
