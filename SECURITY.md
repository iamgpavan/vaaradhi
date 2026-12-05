# Security policy

Vaaradhi connects to databases that hold sensitive data, so security takes priority over features. Please report vulnerabilities privately, as described below.

## Supported versions

Vaaradhi is in beta. Only the latest release receives security fixes; update before reporting if you can.

| Version | Supported |
|---|---|
| Latest release on the [releases page](https://github.com/iamgpavan/vaaradhi-releases/releases) | Yes |
| Any older release | No |

## Report a vulnerability

Don't open a public issue, discussion or pull request. Use GitHub's private reporting: **Security** tab, then **Report a vulnerability** ([direct link](https://github.com/iamgpavan/vaaradhi/security/advisories/new)).

Include:

- the Vaaradhi version and operating system,
- the steps to reproduce, and what an attacker gains,
- a proof of concept if you have one. Use throwaway servers and credentials, never real ones.

## What happens next

| Step | Target |
|---|---|
| Acknowledge the report | 3 working days |
| First assessment (valid or not, and severity) | 10 working days |
| Fix released, for a confirmed issue | 90 days, sooner for severe issues |

Vaaradhi is maintained by one person, so these are targets, not guarantees. You'll get updates in the advisory thread. Once a fix is released, the advisory is published with a CVE where one applies, and the changelog lists the fix under **Security**. You are credited by the name you choose, unless you prefer not to be.

Please keep the details private until the advisory is published, or until 90 days have passed, whichever comes first.

## Scope

In scope: the Vaaradhi app and its source in this repository, the release and publish workflows, the installers on the releases page, and the Homebrew tap.

Out of scope:

- an attacker who already runs code as your user, or as an administrator, on your computer (see the [threat model](https://iamgpavan.github.io/vaaradhi/security/threat-model#out-of-scope)),
- vulnerabilities in the database servers themselves, or in operating system components,
- builds from any source other than the releases page or the Homebrew tap,
- missing hardening with no demonstrated impact, such as findings from automated scanners alone.

## Security model

The protections Vaaradhi enforces are listed in the [security model](https://iamgpavan.github.io/vaaradhi/security/), and the [threat model](https://iamgpavan.github.io/vaaradhi/security/threat-model) maps each threat to its mitigation. Both live in [`docs/security/`](docs/security/).
