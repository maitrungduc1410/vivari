---
"@vivari/core": minor
---

`BootOptions.localhostSubdomains: "host"` sends `*.localhost` names to the host instead of the VM's loopback, so code in the VM can reach a host dev server on `https://<name>.localhost` (#80). The default (`"vm"`) is unchanged, and plain `localhost` and loopback addresses stay the VM's either way. The `ERR_VIVARI_LOOPBACK_TLS` error now says which rule made the host local and, for `*.localhost`, how to change it.
