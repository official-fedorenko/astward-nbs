# License file format (format 1)

Implemented in `core/license.js` (the reference: import `signLicense` and `openLicense` from there). A license is data: opening one never runs code, and it is checked offline.

## File

JSON, at most 64 KB, stored on the client as `data/license.json`:

```json
{
  "format": 1,
  "signer": "vendor",
  "payload": "<base64url of the payload JSON bytes>",
  "signature": "<base64url, 64-byte Ed25519 signature>"
}
```

- `signer`: id of a key in the client's `trust.json` (the same keys and ids as for `.nbspkg` packages; several keys may be trusted at once, which makes rotation possible). `^[a-z0-9][a-z0-9._-]{0,63}$`.
- The signature is over `"nbslic1\0" + payload bytes` exactly as stored (decode the base64url, do not reserialize). It is checked before the payload is believed.

## Payload

```json
{
  "id": "lic-2026-0001",
  "customer": "Acme Ltd",
  "issued": "2026-12-14",
  "modules": {
    "crm":  { "expires": "2027-12-31" },
    "wiki": { "expires": null }
  }
}
```

- `id`: `^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$`, unique per issued license; the agent sends it in a check-in so the hub can tell whether the client has the current one.
- `customer`: plain text, 1..100 characters, no control characters, no `<` or `>`.
- `issued`: ISO date or datetime (`2026-12-14` or `2026-12-14T09:00:00Z`). A client refuses a license whose `issued` is older than the installed one (no rollback to an old expiry), so a renewal must have a later `issued`.
- `modules`: at most 200 entries, name `^[a-z][a-z0-9-]{0,63}$`. `expires`: ISO date (the end is the start of that day, UTC) or `null` (no end date). Unknown fields are refused.

Only modules whose `module.json` has `"license": true` are licensed. The core, `auth` and `admin` never are.

## What the client does (soft enforcement)

| State | When | Effect |
|---|---|---|
| ok | before `expires`, or no end date | full work; a warning in the admin when 30 days or fewer are left |
| grace | up to 14 days after `expires` | full work, warning in the admin |
| expired | later | the module is read-only: GET/HEAD/OPTIONS work, other methods answer `403` with code `license` |
| missing | no license, or the module is not listed | same as expired |

Data and sign-in are never blocked. A broken or untrusted license file is ignored (reason shown in the admin) and acts as "no license".

## Tools

- `node setup.js license sign <payload.json> --key <private key> --signer <id> [--out file]` (vendor side)
- `node setup.js license install <file>`, `node setup.js license show` (client side); the admin page `/admin/license` does the same. A running server picks up a replaced file within a minute.
- Keys: `node setup.js pkg keygen <id>`; the client adds the public key with `node setup.js pkg trust add <id> <key> --license-only` (one step: the key signs licenses only and no package; without the flag it is a module-package key).
