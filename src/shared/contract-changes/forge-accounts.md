Adds `inf:forges:account` and an optional `account` on a `signIns` row of `inf:forges`, so a host can have several accounts signed in beside its default.
A row without `account` is the host's default account, as every row was before.
An older view is never sent a row with `account`, so it lists each host once as it did, and it offers no way to add another account.
A `signIns` row also carries `id`, the account's number on the host, which a saved repository pick names so a renamed login keeps it; `inf:forges` carries `repoAccounts`, the login the host signs each repository's requests with; a listed project carries `account` when the host has several; and the `add-code` order may name the `account` to sign in again.
