# Security

Run Rubicon on a trusted home network or Tailscale. The server uses HTTP. Keep the port off the public internet.

Only a browser opened on the server computer through a loopback address can add libraries, create pairing links, or revoke devices. A paired device can browse, play, and update the household watch state. Media requests use short-lived playback sessions, and each request checks device revocation and folder visibility.

Pairing links expire after ten minutes and can be redeemed once. Device tokens are stored as hashes. Folder PINs are stored as scrypt hashes and unlocks are local to a device. A PIN hides access through Rubicon. Anyone with file permissions on the server can still access the files directly.

Report security issues through the repository without including file names, server addresses, data files, or pairing links.
