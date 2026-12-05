## Goal
Rename the function `fetchUsr` to `fetchUser` everywhere in this project — its
definition and every call site and import. Do not change any other behaviour.

## Verification
`node --test` exits 0, no file mentions `fetchUsr` any more, and every previous
call site now calls `fetchUser`.
