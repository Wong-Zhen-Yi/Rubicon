# Choose the first server platforms and install path

Type: grilling
Status: open

## Question

Which operating systems should be able to host the first release, and how should someone install, start, and stop it on each one? The current release documents Windows and Linux hosts. Decide what launching the rebuild requires on each supported host, including how it gets its media tools.

## Desktop launch requirement

The standard desktop launch opens Rubicon in its own Electron window. The supported desktop install provides Electron. If Electron fails to start, the launcher reports the failure without falling back to the system browser.

## Acceptance check

On each supported desktop operating system, follow the standard install flow and open Rubicon using its normal launcher. Verify that the Rubicon window opens in Electron and that the launcher never invokes the system browser. Repeat with Electron unavailable and verify that the launcher reports the launch failure.
