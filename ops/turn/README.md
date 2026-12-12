# Use an existing server as a TURN relay

ScreenInvite's hosted Worker handles invitations. The TURN relay is optional
and can run on a Linux machine you already operate. Use a public IPv4 address
or a gateway where you can forward the relay ports. If you use a DNS name,
point a DNS-only A record at the public address.

From the root of the ScreenInvite checkout on that server:

```sh
node ops/turn/configure.mjs init <hostname> <public-ipv4> [interface-ipv4]
turnserver -c "$PWD/ops/turn/runtime/turnserver.conf"
node ops/turn/configure.mjs credentials 120
```

Use the optional interface IPv4 address when the server is behind NAT. Forward
3478 over UDP and TCP and 49160–49223 over UDP to the same ports on that
interface. Run `turnserver` with an unprivileged service account that can read
the generated private file. Enable the service only on a machine you operate.

Paste the URLs, username, and password from `credentials` into **Use my own
TURN relay** when starting a ScreenInvite session. Enter the two URLs on the
same line separated by spaces. The helper issues fresh credentials for up to
two hours. It keeps the signing secret in the generated configuration, which
is ignored by Git. Coturn applies per-user and server-wide allocation limits.

The generated listener uses TURN on UDP or TCP port 3478. If networks require
TLS on port 443, an operator can configure TURN over TLS with a certificate as
described in the [Coturn configuration reference](https://github.com/coturn/coturn/blob/master/examples/etc/turnserver.conf).
