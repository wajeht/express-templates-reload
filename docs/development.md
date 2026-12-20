## ⚙️ How It Works

1. **File watching**: Uses `fs.watch()` to monitor template and asset changes
2. **Script injection**: Automatically injects minimal client-side code into HTML responses via standard Express middleware
3. **Server-Sent Events**: Establishes a persistent connection between browser and server through a plain route on the app
4. **Real-time notifications**: Changes are pushed immediately when detected
5. **Auto-reconnection**: The browser reconnects automatically if the connection is lost

## 📝 Notes

- The package only runs in development mode (`NODE_ENV !== 'production'`)
- When watching directories, you must specify file extensions
- Watch paths are resolved from `process.cwd()`, so absolute paths are safer in larger apps
- The client script is automatically injected before the closing `</head>` tag
- The reload endpoint is served at the `/express-templates-reload` route on the app, so no HTTP server reference is required
- The library does not patch or mutate the Express app; it only adds middleware and a route
- Returns a handle with `dispose()` for tearing down watchers and ending open connections
- `options.quiet` suppresses browser logs too unless `options.clientQuiet` overrides it
