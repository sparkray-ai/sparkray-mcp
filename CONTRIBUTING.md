# Contributing to SparkRay MCP

Thank you for your interest in contributing to `@sparkray/mcp`.

## Development setup

Requirements:

- Node.js 22.13 or newer
- npm

Install dependencies and run the test suite:

```bash
npm ci
npm run typecheck
npm test
```

## Making changes

1. Fork the repository and create a branch from `main`.
2. Keep changes focused and add or update unit tests in `test/` for any behavioral change.
3. Ensure `npm run typecheck` and `npm test` pass before opening a pull request.
4. Keep manifest files (`package.json`, `plugin.json`, `mcp.json`, `server.json`, and `gemini-extension.json`) consistent; `test/plugin-manifest.test.ts` checks them automatically.
5. Never commit API keys, secrets, or personal credentials.

## Reporting bugs and requesting features

Open an issue on [GitHub Issues](https://github.com/sparkray-ai/sparkray-mcp/issues) with:

- Node.js version and `@sparkray/mcp` version
- Transport mode (`stdio`, `http`, or hosted Streamable HTTP)
- Steps to reproduce and any `requestId` returned by the API (never include your API key)

## Security vulnerabilities

Please do not report security vulnerabilities in public GitHub issues. Follow the responsible disclosure instructions in [SECURITY.md](SECURITY.md).

## License

By contributing, you agree that your contributions will be licensed under the [MIT License](LICENSE).
