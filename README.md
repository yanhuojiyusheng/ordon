# pi-steward

Multi-agent coordination for [pi](https://pi.dev).

Status: **v0.1 skeleton** — the extension loads and registers a `steward` tool and `/steward` command, but delegation itself is not implemented yet.

## Install

```bash
pi install ./pi-steward        # or: pi -e ./pi-steward
```

## Layout

```
src/index.ts       # extension entry point
```

## Develop

```bash
pnpm install
pnpm typecheck
pnpm dev           # pi -e . with this extension loaded
```

## Roadmap

- [ ] Spawn a child pi process for a named agent role and return its result
- [ ] Parallel and chained dispatch
- [ ] Agent definitions (`agents/*.md`)

## License

MIT
