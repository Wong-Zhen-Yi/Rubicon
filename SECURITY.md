# Security

Rubicon is made for a home network. Read [Security: read this first](README.md#security-read-this-first) before you let other devices connect.

## Who can do what

| Who | Can |
| --- | --- |
| The computer running the server (`trustLocal`) | Everything, including pairing devices and choosing which may manage the server |
| A device allowed to manage | Watch, look through the server's folders, change libraries, settings and updates, remove devices |
| A paired device | Watch, mark as watched, start scans, hide libraries, lock folders with a PIN |
| Tailscale peers, only with `RUBICON_TRUST_TAILNET=1` or its setting | The same as a paired device |
| Anyone else who can reach the port | The web pages without any library contents, and trying a pairing code (at most 30 wrong ones a minute) |

## What is stored

Everything is in the data folder. On Linux and macOS, only the account that runs the server can read `library.db` and its backups.

- **Device sign-ins** are kept as SHA-256 hashes of random 256-bit tokens. A copy of the database can't be used to sign in as a paired device.
- **The pairing code** is kept as it is, because Rubicon has to show it again. Someone who can read `library.db` can pair a device that watches. If a copy of the data folder gets out, choose **New code** and look through **Settings → Devices**.
- **Folder PINs** are kept as scrypt hashes. The locked files themselves aren't encrypted.

## Reporting a problem

Open an issue in this repository. Leave out file names, addresses and pairing codes.
