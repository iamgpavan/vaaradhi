# Troubleshooting

## macOS says Vaaradhi can't be opened

The build is not notarised yet. See [First launch of an unsigned build](./install#first-launch-of-an-unsigned-build).

## A production connection is refused

Production connections need an owner check (see [Production safety](./production-safety)). Vaaradhi refuses them when no check is available:

- **macOS:** Touch ID or your login password must be set up.
- **Windows:** set up Windows Hello (PIN, fingerprint or face) in **Settings**, **Accounts**, **Sign-in options**.
- **Linux:** the polkit policy from the `.deb` or `.rpm` package must be installed, and a polkit authentication agent must be running in your desktop session.

## Passwords are not saved on Linux

Vaaradhi stores passwords through the Secret Service. Start a keyring such as GNOME Keyring or KWallet and unlock it, then save the connection again.

## The server's certificate is not trusted

An error that mentions `UnknownIssuer` means that the server's certificate comes from an authority your computer doesn't know, usually a private one. Get the CA certificate from your server administrator or cloud provider and enter it as the connection's [CA file](./connections#private-certificate-authorities).

## The SSH host key has changed

Vaaradhi refuses the connection and shows the old and new fingerprints. Ask your server administrator whether the server was rebuilt or moved. Replace the key only when they confirm the new fingerprint; otherwise the connection may be intercepted.

## A Redis command is refused

Some commands never run from Vaaradhi because they block the server or the connection: `KEYS` (use the key tree, which uses `SCAN`), `MONITOR`, `SUBSCRIBE` and `PSUBSCRIBE` (use the Pub/Sub live view), `AUTH` (use the connection settings) and `SELECT` (use the database picker). On a production connection, only read commands run.

## A connection shows "disconnected"

Idle sessions close on their own: production after 15 minutes, others after 30 minutes. The next action reopens the connection.

## Report a problem

Open an [issue](https://github.com/iamgpavan/vaaradhi/issues) with the steps to reproduce, your operating system and the Vaaradhi version (**Info** button in the left rail).

::: danger Keep secrets out of issues
Never paste connection strings, passwords, production host names or query results into an issue.
:::

To report a security vulnerability, see [Report a vulnerability](../security/#report-a-vulnerability).
