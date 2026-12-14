# Security policy

The current 7.6.x release line receives security fixes. Until a fix is available, avoid affected operations and use a separate workspace for each trust boundary.

## Reporting privately

Use [GitHub private vulnerability reporting](https://github.com/Nox-TC/Synklix-Agent/security/advisories/new). If the private form is unavailable, open a public issue requesting a private contact channel without disclosing technical details. Include only the affected version, platform and a minimal original example in a private report. Never send live credentials, recordings or third-party source files.

## Trust boundaries

- Point the server at a repository you control. All clients sharing a workspace can read its approved files. A focus path only guides ranking. Keep private caches outside the checkout.
- Treat code, comments and tool responses as untrusted data. Review selections and verify behavior before applying a proposed change.
- The local CLI does not need an API key. A host that explicitly supplies a provider or forwards a view to an AI service determines what data leaves the machine.
- Grant learning and persistent recording only to trusted clients. Keep the loopback monitor URL, local session IDs, private keys and original logs confidential.
- Staging changes is not a sandbox. Run untrusted candidate code in your own isolation boundary. Multi-file publication uses individual renames and cannot guarantee rollback after process or hardware failure.
