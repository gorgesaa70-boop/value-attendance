# Vendored editor libraries (web app only; copied next to the web build by .github/workflows/app.yml)

Unmodified files from the npm packages, served from the app's own origin (the enforced CSP allows `script-src 'self'`
only; none of these files uses eval / new Function):

| file | package | version | license |
|---|---|---|---|
| jodit.fat.min.js, jodit.fat.min.css | jodit (es2021 build, all plugins + languages) | 4.21.1 | MIT |
| paged.polyfill.min.js | pagedjs (dist) | 0.4.3 | MIT |
| purify.min.js | dompurify (dist) | 3.5.1 | Apache-2.0 OR MPL-2.0 |

Their license texts are in `licenses/`. To update: `npm pack <pkg>@<version>`, copy the same files, run
`node --test app/web_editor/test/` (Playwright: RTL editing, fields, tables, pagination, print to PDF).
