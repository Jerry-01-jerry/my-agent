'use strict';

// C2：悬浮 HUD 小条窗口管理与 IPC（ui/hud/index.js）
// 透明置顶无边框窗口，可停靠屏幕左/上/右边缘，实时反映各项目与成员状态及待确认卡。

const fs = require('fs');
const path = require('path');

function logWindowEvent(electron, event, window, details = {}) {
  try {
    const logPath = path.join(electron.app.getPath('userData'), 'hud-window.log');
    const live = window && !window.isDestroyed();
    const bounds = live ? window.getBounds() : null;
    const display = bounds ? electron.screen.getDisplayMatching(bounds) : null;
    const entry = {
      time: new Date().toISOString(),
      pid: process.pid,
      event,
      windowId: live ? window.id : null,
      isVisible: live ? window.isVisible() : null,
      isMinimized: live ? window.isMinimized() : null,
      bounds,
      display: display ? { id: display.id, bounds: display.bounds, workArea: display.workArea } : null,
      dockVisible: electron.app.dock?.isVisible() ?? null,
      ...details,
    };
    if ((fs.statSync(logPath, { throwIfNoEntry: false })?.size ?? 0) >= 256 * 1024) {
      fs.renameSync(logPath, `${logPath}.1`);
    }
    fs.appendFileSync(logPath, `${JSON.stringify(entry)}\n`, { mode: 0o600 });
  } catch (error) {
    console.warn('[hud-window]', event, error.code || error.name);
  }
}

const HUD_CHANNELS = Object.freeze({
  GET_SNAPSHOT: 'hud:getSnapshot',
  SET_VISIBLE: 'hud:setVisible',
  SET_DOCK: 'hud:setDock',
  FOCUS_PROJECT: 'hud:focusProject',
  APPROVE_PENDING: 'hud:approvePending',
  HIT_REGIONS: 'hud:hitRegions',
  DRAG: 'hud:drag',
});

function getHudHtmlPath() {
  return path.join(__dirname, 'index.html');
}

function getHudPreloadPath() {
  return path.join(__dirname, 'preload.js');
}

function normalizeDock(dock) {
  return dock === 'left' || dock === 'top' || dock === 'right' ? dock : 'right';
}

function computeHudBounds(dock, workArea, offset = 0.5) {
  const wa = workArea || { x: 0, y: 0, width: 1440, height: 900 };
  const d = normalizeDock(dock);
  if (d === 'top') {
    const width = Math.min(620, Math.max(420, wa.width - 40));
    const height = Math.min(540, Math.max(360, wa.height - 60));
    return {
      x: Math.round(wa.x + Math.min(Math.max(0, wa.width * offset - width / 2), Math.max(0, wa.width - width))),
      y: Math.round(wa.y + 4),
      width,
      height,
    };
  }
  const width = 370;
  const height = Math.min(560, Math.max(360, wa.height - 80));
  const y = Math.round(wa.y + Math.min(Math.max(0, wa.height * offset - height / 2), Math.max(0, wa.height - height)));
  const x = d === 'left'
    ? Math.round(wa.x + 2)
    : Math.round(wa.x + wa.width - width - 2);
  return { x, y, width, height };
}

function resolveDockFromPoint(screenX, screenY, workArea) {
  const wa = workArea || { x: 0, y: 0, width: 1440, height: 900 };
  const left = Math.abs(screenX - wa.x);
  const top = Math.abs(screenY - wa.y);
  const right = Math.abs(screenX - (wa.x + wa.width));
  if (top <= Math.min(left, right)) return 'top';
  return left <= right ? 'left' : 'right';
}

function containsPoint(rect, x, y) {
  return rect && x >= rect.x && y >= rect.y && x < rect.x + rect.width && y < rect.y + rect.height;
}

function createHudRuntime(options = {}) {
  let dock = normalizeDock(options.initialDock || 'right');
  let visible = Boolean(options.initialVisible);
  let win = null;
  let projects = [];
  const getElectron = () => options.electron || require('electron');
  let dockPosition = options.initialPosition || null;
  let hitRegions = {};
  let pointerTimer = null;
  let mouseThrough = null;
  let hovered = false;
  let press = null;
  const log = (event, details) => {
    if (options.logWindowEvent) options.logWindowEvent(event, win, details);
  };

  function getWorkArea() {
    const { screen } = getElectron();
    const dockDisplay = dockPosition && screen.getAllDisplays().find(d => d.id === dockPosition.displayId);
    const anchor = options.getAnchorBounds?.();
    return (dockDisplay || (anchor ? screen.getDisplayMatching(anchor) : screen.getPrimaryDisplay())).workArea;
  }

  function buildSnapshot() {
    if (typeof options.getProjects === 'function') {
      try {
        const fresh = options.getProjects();
        if (Array.isArray(fresh)) projects = fresh;
      } catch (_) {}
    }
    const area = getWorkArea();
    const offset = dockPosition?.offset ?? 0.5;
    const bounds = computeHudBounds(dock, area, offset);
    return {
      ok: true,
      visible: Boolean(win && !win.isDestroyed() && win.isVisible()),
      dock,
      dockAnchor: dock === 'top' ? area.x + area.width * offset - bounds.x : area.y + area.height * offset - bounds.y,
      projects,
    };
  }

  function pushUpdate() {
    if (!win || win.isDestroyed()) return;
    try {
      win.webContents.send('hud:update', buildSnapshot());
    } catch (_) {}
  }

  function positionWindow() {
    if (!win || win.isDestroyed()) return;
    win.setBounds(computeHudBounds(dock, getWorkArea(), dockPosition?.offset), false);
  }

  function setMouseThrough(ignore) {
    if (mouseThrough === ignore) return;
    win.setIgnoreMouseEvents(ignore);
    mouseThrough = ignore;
  }

  function updatePointer() {
    if (!visible || !win || win.isDestroyed()) return;
    if (press) {
      setMouseThrough(false);
      movePress(getElectron().screen.getCursorScreenPoint());
      return;
    }
    const point = getElectron().screen.getCursorScreenPoint();
    const bounds = win.getBounds();
    const x = point.x - bounds.x;
    const y = point.y - bounds.y;
    const overHud = Boolean(containsPoint(hitRegions.hud, x, y));
    setMouseThrough(!overHud && !containsPoint(hitRegions.toast, x, y));
    if (hovered !== overHud) {
      hovered = overHud;
      win.webContents.send('hud:hover', hovered);
      log(hovered ? 'hud.hover-enter' : 'hud.hover-leave', { dock, point });
    }
  }

  function stopTracking() {
    clearInterval(pointerTimer);
    pointerTimer = null;
    hovered = false;
    press = null;
  }

  function setHitRegions(regions) {
    hitRegions = regions;
    updatePointer();
  }

  function ensureWindow() {
    if (win && !win.isDestroyed()) return win;
    const { BrowserWindow } = getElectron();
    const bounds = computeHudBounds(dock, getWorkArea(), dockPosition?.offset);
    win = new BrowserWindow({
      x: bounds.x,
      y: bounds.y,
      width: bounds.width,
      height: bounds.height,
      frame: false,
      transparent: true,
      acceptFirstMouse: true,
      hasShadow: false,
      resizable: false,
      movable: true,
      enableLargerThanScreen: true,
      minimizable: false,
      maximizable: false,
      fullscreenable: false,
      skipTaskbar: true,
      alwaysOnTop: true,
      ...(process.platform === 'darwin' ? { type: 'panel' } : {}),
      show: false,
      backgroundColor: '#00000000',
      webPreferences: {
        preload: getHudPreloadPath(),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        webSecurity: true,
      },
    });
    log('hud.created', { dock });
    mouseThrough = null;
    hitRegions = {};
    setMouseThrough(true);
    try {
      win.setAlwaysOnTop(true, 'floating');
      if (typeof win.setVisibleOnAllWorkspaces === 'function') {
        win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true });
      }
    } catch (_) {}
    log('hud.configured');
    win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    win.webContents.on('before-mouse-event', (event, mouse) => {
      if (mouse.type !== 'mouseUp' || (mouse.button && mouse.button !== 'left') || !press) return;
      const point = getElectron().screen.getCursorScreenPoint();
      if (movePress(point)) {
        event.preventDefault();
        finishPress(point);
      }
    });
    win.on('show', () => log('hud.show'));
    win.on('hide', () => log('hud.hide'));
    win.on('closed', () => {
      stopTracking();
      win = null;
      visible = false;
    });
    win.webContents.once('did-finish-load', () => {
      log('hud.loaded');
      pushUpdate();
    });
    win.loadFile(getHudHtmlPath()).catch(error => log('hud.load-failed', { error: error.code || error.name }));
    return win;
  }

  function setVisible(nextVisible) {
    visible = Boolean(nextVisible);
    if (visible) {
      const w = ensureWindow();
      if (!w.isVisible()) {
        positionWindow();
        updatePointer();
        log('hud.show-requested', { dock });
        if (typeof w.showInactive === 'function') w.showInactive();
        else w.show();
        log('hud.after-show');
      }
      if (!pointerTimer) pointerTimer = setInterval(updatePointer, 16);
    } else if (win && !win.isDestroyed()) {
      if (press?.moving) {
        positionWindow();
        log('hud.drag-cancel', { dock, reason: 'hidden' });
      }
      stopTracking();
      win.hide();
    }
    pushUpdate();
    return { ok: true, visible, dock };
  }

  function setDock(nextDock, source = 'command') {
    const previousDock = dock;
    dock = normalizeDock(nextDock);
    if (previousDock !== dock) dockPosition = null;
    positionWindow();
    pushUpdate();
    if (previousDock !== dock) {
      if (source !== 'settings') options.onDockChange?.(dock, dockPosition);
      log('hud.dock-changed', { previousDock, dock, source });
    }
    return { ok: true, dock };
  }

  function movePress(point) {
    const dx = point.x - press.point.x;
    const dy = point.y - press.point.y;
    if (!press.moving) {
      if (Math.hypot(dx, dy) < 8) return false;
      press.moving = true;
      log('hud.drag-start', { dock, point: press.point, expanded: press.point.expanded });
      win.webContents.send('hud:drag-state', { moving: true });
    }
    if (dx !== press.dx || dy !== press.dy) {
      const { x, y, width, height } = press.bounds;
      win.setBounds({ x: x + dx, y: y + dy, width, height }, false);
      press.dx = dx;
      press.dy = dy;
    }
    return true;
  }

  function finishPress(point) {
    if (!press) return;
    const moving = press.moving;
    press = null;
    if (moving) {
      const display = getElectron().screen.getDisplayNearestPoint(point);
      const area = display.workArea;
      const previousDock = dock;
      dock = resolveDockFromPoint(point.x, point.y, area);
      const offset = dock === 'top' ? (point.x - area.x) / area.width : (point.y - area.y) / area.height;
      dockPosition = { displayId: display.id, offset: Math.max(0, Math.min(1, offset)) };
      positionWindow();
      options.onDockChange?.(dock, dockPosition);
      pushUpdate();
      if (previousDock !== dock) log('hud.dock-changed', { previousDock, dock, source: 'drag' });
      log('hud.drag-snap', { dock, point, position: dockPosition });
    }
    win.webContents.send('hud:drag-state', { finished: true, moving });
    updatePointer();
  }

  function drag(action, expanded) {
    if (!visible || !win || win.isDestroyed()) return;
    const point = getElectron().screen.getCursorScreenPoint();
    if (action === 'press' && !press) {
      press = { point: { ...point, expanded }, bounds: win.getBounds(), moving: false };
      setMouseThrough(false);
    } else if (action === 'release' && press) {
      movePress(point);
      finishPress(point);
    }
  }

  function setProjects(nextProjects) {
    projects = Array.isArray(nextProjects) ? nextProjects : [];
    pushUpdate();
  }

  function emitDispatchAnim(fromKey, toKey) {
    if (!win || win.isDestroyed()) return;
    try { win.webContents.send('hud:dispatchAnim', { fromKey, toKey }); } catch (_) {}
  }

  function emitToast(payload) {
    if (!win || win.isDestroyed()) return;
    try { win.webContents.send('hud:toast', payload || {}); } catch (_) {}
  }

  function destroy() {
    stopTracking();
    if (win && !win.isDestroyed()) {
      try { win.destroy(); } catch (_) {}
    }
    win = null;
  }

  return {
    getWindow: () => win,
    getDock: () => dock,
    isVisible: () => Boolean(win && !win.isDestroyed() && win.isVisible()),
    buildSnapshot,
    setVisible,
    setDock,
    setHitRegions,
    drag,
    logHover(open) {
      log(open ? 'hud.hover-expanded' : 'hud.hover-collapsed', { dock, delayMs: open ? 180 : 260 });
    },
    setProjects,
    pushUpdate,
    emitDispatchAnim,
    emitToast,
    destroy,
  };
}

function registerHudIpc(ipcMain, options = {}) {
  if (!ipcMain || typeof ipcMain.handle !== 'function') {
    throw new TypeError('ui/hud.register 需要有效的 Electron ipcMain 实例。');
  }
  const runtime = options.runtime || createHudRuntime(options);

  const handlers = {
    [HUD_CHANNELS.GET_SNAPSHOT]: async () => runtime.buildSnapshot(),
    [HUD_CHANNELS.SET_VISIBLE]: async (_ev, payload) => runtime.setVisible(Boolean(payload && payload.visible)),
    [HUD_CHANNELS.SET_DOCK]: async (_ev, payload) => runtime.setDock(payload && payload.dock),
    [HUD_CHANNELS.FOCUS_PROJECT]: async (_ev, payload) => {
      if (typeof options.onFocusProject === 'function') {
        await options.onFocusProject(payload && payload.spaceId);
      }
      return { ok: true, spaceId: payload && payload.spaceId || null };
    },
    [HUD_CHANNELS.APPROVE_PENDING]: async (_ev, payload) => {
      if (typeof options.onApprovePending === 'function') {
        return options.onApprovePending(payload || {});
      }
      return { ok: true };
    },
  };

  for (const [ch, fn] of Object.entries(handlers)) {
    if (typeof ipcMain.removeHandler === 'function') {
      try { ipcMain.removeHandler(ch); } catch (_) {}
    }
    ipcMain.handle(ch, fn);
  }

  const listeners = {
    [HUD_CHANNELS.HIT_REGIONS]: (payload) => {
      runtime.setHitRegions(payload || {});
      if (typeof payload?.hoverOpen === 'boolean') runtime.logHover(payload.hoverOpen);
    },
    [HUD_CHANNELS.DRAG]: (payload) => {
      const { action, expanded } = payload || {};
      if (action === 'press' || action === 'release') runtime.drag(action, Boolean(expanded));
    },
  };
  for (const [ch, listener] of Object.entries(listeners)) {
    ipcMain.removeAllListeners(ch);
    ipcMain.on(ch, (ev, payload) => {
      if (ev.sender === runtime.getWindow()?.webContents) listener(payload);
    });
  }

  return {
    channels: Object.values(HUD_CHANNELS),
    runtime,
  };
}

module.exports = {
  HUD_CHANNELS,
  getHudHtmlPath,
  getHudPreloadPath,
  normalizeDock,
  computeHudBounds,
  resolveDockFromPoint,
  logWindowEvent,
  createHudRuntime,
  register: registerHudIpc,
};
