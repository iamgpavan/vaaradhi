# Connections

A connection is a saved profile: the server address, the user, an optional SSH tunnel, and an environment tag. Passwords are not part of the profile; they go to the system secret store (see [Your data and privacy](./privacy)).

![Home screen with saved connections](/screenshots/home.png)

## Add a connection

1. Press **⌘N** (Ctrl+N on Windows and Linux), or click **New connection** on the home screen.
2. Pick the engine: PostgreSQL, MySQL / MariaDB, SQLite, Redis or MongoDB.
3. Fill in the **Server** section:
   - **Name** and an optional **Group**, used to sort the home screen.
   - **Environment**: `local`, `dev`, `uat`, `stage` or `prod`. The tag colours the connection, and `prod` turns on [production safety](./production-safety).
   - **Host**, **Port**, **User** and **Password**. SQLite asks for a **File** instead.
   - **TLS**: *Verify certificate and hostname* (the default), *Encrypt, don't verify certificate*, or *Off*.
   - **CA file** (optional, with *Verify certificate and hostname*): see [Private certificate authorities](#private-certificate-authorities).
4. Click **Test connection** to try it, then **Add connection**.

For MongoDB you can paste a `mongodb://` or `mongodb+srv://` connection string into **Host**. Vaaradhi moves a `user:password@` part out of the string: the user goes to **User** and the password to the secret store.

![A production connection being edited](/screenshots/connection-prod.png)

## Private certificate authorities

If your server's certificate comes from a private certificate authority (CA), enter the path of the CA's certificate in **CA file**. AWS RDS is a common case: download [its certificate bundle](https://docs.aws.amazon.com/AmazonRDS/latest/UserGuide/UsingWithRDS.SSL.html) and use that file.

- The file must be in PEM format (it contains `-----BEGIN CERTIFICATE-----`). It can hold several certificates.
- Only the certificates in the file are trusted for this connection. The system's own list is not used.
- The host name is still checked.
- Vaaradhi saves the path, not the file. Keep the file where it is.
- After you change the path, enter the database password again.

## SSH tunnels

Turn on **SSH tunnel** to reach a database that only listens inside a private network. Fill in the bastion **Host**, **SSH port** and **User**, and pick how to authenticate:

| Auth | What it uses |
|---|---|
| SSH agent | Keys loaded in your running `ssh-agent` |
| Key file | A private key file such as `~/.ssh/id_ed25519`, or a PuTTY `.ppk`; an optional **Passphrase** is stored in the secret store |
| Password | The SSH password, stored in the secret store |

Connections to the same bastion share one tunnel.

### Host keys

Vaaradhi checks the bastion's host key before sending any credential:

- A key listed in `~/.ssh/known_hosts` or trusted earlier in Vaaradhi connects without a prompt. Vaaradhi reads `~/.ssh/known_hosts` but never writes to it.
- An unknown host shows its fingerprint and a **Trust and connect** button. Compare the fingerprint with your server administrator before trusting it.
- A changed key is refused, with both fingerprints shown. Replacing it needs an explicit confirmation, because a changed key is what a man-in-the-middle attack looks like.

## Open a connection

Click a connection on the home screen or in the left rail. **⌘1** to **⌘9** switch between connections in the rail, and **⌘0** returns home. Inside a connection, **⌘K** picks a database and **⌘T** opens a new tab.

A connection that drops is reopened on next use. Idle sessions close on their own: production after 15 minutes, others after 30 minutes unless a live view is using them.
