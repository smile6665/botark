const http = require('node:http')
const { app, BrowserWindow } = require('electron')

app.commandLine.appendSwitch('remote-debugging-port', '0')
if (process.env.BOTARK_BENCH_SWIFTSHADER === '1') {
  app.commandLine.appendSwitch('use-gl', 'angle')
  app.commandLine.appendSwitch('use-angle', 'swiftshader')
  app.commandLine.appendSwitch('enable-unsafe-swiftshader')
}

function rendererMetrics(win) {
  const webContentsId = win.webContents.id
  const metric = app.getAppMetrics().find((m) => m.type === 'Tab' && m.webContentsId === webContentsId) ??
    app.getAppMetrics().find((m) => m.type === 'Tab')
  return {
    percentCPUUsage: metric?.cpu?.percentCPUUsage ?? 0,
    cumulativeCPUSeconds: metric?.cpu?.cumulativeCPUUsage ?? 0,
    idleWakeupsPerSecond: metric?.cpu?.idleWakeupsPerSecond ?? 0
  }
}

app.whenReady().then(async () => {
  const win = new BrowserWindow({
    show: false,
    width: 1280,
    height: 900,
    // Keep Chromium's default backgroundThrottling so `win.hide()` flips `document.hidden` to true.
    webPreferences: {}
  })
  await win.loadURL(process.env.BOTARK_BENCH_HTML)
  win.showInactive()

  const server = http.createServer((req, res) => {
    res.setHeader('content-type', 'application/json')
    if (req.url === '/hide') {
      win.hide()
      res.end(JSON.stringify({ visible: win.isVisible() }))
      return
    }
    if (req.url === '/show') {
      win.showInactive()
      res.end(JSON.stringify({ visible: win.isVisible() }))
      return
    }
    if (req.url === '/metrics') {
      res.end(JSON.stringify({ visible: win.isVisible(), ...rendererMetrics(win) }))
      return
    }
    res.statusCode = 404
    res.end('{}')
  })
  server.listen(0, '127.0.0.1', () => {
    process.stdout.write(`CONTROL_PORT=${server.address().port}\n`)
  })
})
