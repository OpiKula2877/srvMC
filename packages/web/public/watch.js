// Runs inside BlueMap's page (served by the panel under /api/servers/:id/watch/) and turns the map into
// a camera locked behind one player. There is nothing to steer: BlueMap's own controls are replaced,
// so the mouse, the keyboard and touch do nothing here. The panel picks the player with a message.
(() => {
  const POLL = 500;
  const RAD = Math.PI / 180;
  const EYE = 1.62;
  const state = { name: null, live: null, sent: '', switching: false };
  const actors = new Map();
  let app, Three, root, cam;

  const say = (status) => {
    if (status === state.sent) return;
    state.sent = status;
    parent.postMessage({ type: 'srvmc-watch', status, name: state.name }, location.origin);
  };

  window.addEventListener('message', (e) => {
    if (e.origin !== location.origin || e.source !== parent || e.data?.type !== 'srvmc-watch-player') return;
    if (e.data.name === state.name) return;
    state.name = e.data.name;
    state.live = null;
    state.sent = '';
    if (cam) cam.jump = true;
    say('loading');
  });

  // Nothing typed or clicked here may reach the map, not even with the page opened on its own.
  for (const type of ['keydown', 'keyup', 'wheel', 'mousedown', 'mousemove', 'pointerdown', 'pointermove', 'touchstart', 'touchmove', 'contextmenu', 'click', 'dblclick']) {
    window.addEventListener(type, (e) => { e.stopImmediatePropagation(); e.preventDefault(); }, { capture: true, passive: false });
  }

  // ---- The player's model -------------------------------------------------------------------------

  // Where each part sits on a 64x64 skin: [u, v] of the part's box, and of its outer layer.
  const PARTS = {
    head: { size: [8, 8, 8], uv: [0, 0], over: [32, 0], at: [0, 24, 0], pivot: [0, 4, 0] },
    body: { size: [8, 12, 4], uv: [16, 16], over: [16, 32], at: [0, 18, 0], pivot: [0, 0, 0] },
    armR: { size: [4, 12, 4], uv: [40, 16], over: [40, 32], at: [-6, 22, 0], pivot: [0, -4, 0] },
    armL: { size: [4, 12, 4], uv: [32, 48], over: [48, 48], at: [6, 22, 0], pivot: [0, -4, 0] },
    legR: { size: [4, 12, 4], uv: [0, 16], over: [0, 32], at: [-2, 12, 0], pivot: [0, -6, 0] },
    legL: { size: [4, 12, 4], uv: [16, 48], over: [0, 48], at: [2, 12, 0], pivot: [0, -6, 0] },
  };

  function box([w, h, d], [u, v], grow) {
    const g = new Three.BoxGeometry(w + grow, h + grow, d + grow);
    // three's side order: +x, -x, +y, -y, +z, -z. The model faces +z.
    const faces = [
      [u + d + w, v + d, d, h],
      [u, v + d, d, h],
      [u + d, v, w, d],
      [u + d + w, v, w, d],
      [u + d, v + d, w, h],
      [u + d + w + d, v + d, w, h],
    ];
    const uv = g.attributes.uv;
    faces.forEach(([x, y, fw, fh], i) => {
      const l = x / 64, r = (x + fw) / 64, top = 1 - y / 64, bottom = 1 - (y + fh) / 64;
      uv.setXY(i * 4, l, top); uv.setXY(i * 4 + 1, r, top); uv.setXY(i * 4 + 2, l, bottom); uv.setXY(i * 4 + 3, r, bottom);
    });
    return g;
  }

  /** A plain player for accounts without a skin. */
  function defaultSkin() {
    const c = document.createElement('canvas');
    c.width = c.height = 64;
    const g = c.getContext('2d');
    const fill = (color, x, y, w, h) => { g.fillStyle = color; g.fillRect(x, y, w, h); };
    fill('#c69474', 0, 0, 32, 16);
    fill('#4a3222', 0, 0, 32, 10); fill('#c69474', 9, 9, 6, 7); fill('#c69474', 16, 0, 8, 8);
    fill('#ffffff', 9, 12, 1, 1); fill('#46558f', 10, 12, 1, 1); fill('#46558f', 13, 12, 1, 1); fill('#ffffff', 14, 12, 1, 1); fill('#8e5f47', 11, 14, 2, 1);
    fill('#3f8f86', 16, 16, 24, 16);
    fill('#c69474', 40, 16, 16, 16); fill('#3f8f86', 40, 16, 16, 8);
    fill('#c69474', 32, 48, 16, 16); fill('#3f8f86', 32, 48, 16, 8);
    fill('#3d4377', 0, 16, 16, 16); fill('#5b5b63', 0, 29, 16, 3);
    fill('#3d4377', 16, 48, 16, 16); fill('#5b5b63', 16, 61, 16, 3);
    return c;
  }

  function texture(image) {
    const tex = new Three.CanvasTexture(image);
    tex.magFilter = tex.minFilter = Three.NearestFilter;
    tex.generateMipmaps = false;
    tex.colorSpace = Three.SRGBColorSpace;
    return tex;
  }

  async function loadSkin(uuid) {
    const res = await fetch(`skin/${encodeURIComponent(uuid)}`).catch(() => null);
    if (!res || res.status !== 200) return null;
    const bmp = await createImageBitmap(await res.blob());
    const c = document.createElement('canvas');
    c.width = c.height = 64;
    const g = c.getContext('2d');
    g.drawImage(bmp, 0, 0);
    // Skins from before 1.8 are half as tall: the left limbs reuse the right ones and there is one outer layer.
    if (bmp.height === 32) {
      g.drawImage(bmp, 0, 16, 16, 16, 16, 48, 16, 16);
      g.drawImage(bmp, 40, 16, 16, 16, 32, 48, 16, 16);
    }
    return { image: c, slim: res.headers.get('x-slim') === '1' };
  }

  class Actor {
    constructor(p) {
      this.uuid = p.uuid;
      this.group = new Three.Group();
      this.group.scale.setScalar(0.9375 / 16);
      this.pos = new Three.Vector3(p.x, p.y, p.z);
      this.from = this.pos.clone();
      this.to = this.pos.clone();
      this.yaw = this.fromYaw = this.toYaw = p.yaw;
      this.pitch = this.fromPitch = this.toPitch = p.pitch;
      this.bodyYaw = p.yaw;
      this.at = performance.now();
      this.stride = 0;
      this.swing = 0;
      this.build(texture(defaultSkin()), false);
      root.add(this.group);
      void loadSkin(p.uuid).then((s) => s && this.group.parent && this.build(texture(s.image), s.slim)).catch(() => {});
    }

    build(tex, slim) {
      this.clear();
      const inner = new Three.MeshBasicMaterial({ map: tex });
      const outer = new Three.MeshBasicMaterial({ map: tex, alphaTest: 0.5, side: Three.DoubleSide });
      this.joints = {};
      for (const [key, part] of Object.entries(PARTS)) {
        const size = slim && key.startsWith('arm') ? [3, 12, 4] : part.size;
        const joint = new Three.Group();
        joint.position.set(...part.at);
        if (slim && key.startsWith('arm')) joint.position.x *= 5.5 / 6;
        for (const [uv, grow, mat] of [[part.uv, 0, inner], [part.over, 0.5, outer]]) {
          const mesh = new Three.Mesh(box(size, uv, grow), mat);
          mesh.position.set(...part.pivot);
          joint.add(mesh);
        }
        joint.rotation.order = 'YXZ';
        this.group.add(joint);
        this.joints[key] = joint;
      }
    }

    clear() {
      this.group.traverse((o) => {
        if (!o.isMesh) return;
        o.geometry.dispose();
        o.material.map?.dispose();
        o.material.dispose();
      });
      this.group.clear();
    }

    remove() {
      this.clear();
      this.group.parent?.remove(this.group);
    }

    /** A new report: glide there until the next one is due. Far jumps (teleport, respawn) are not walked. */
    aim(p) {
      const to = new Three.Vector3(p.x, p.y, p.z);
      const far = to.distanceTo(this.pos) > 24;
      this.from.copy(far ? to : this.pos);
      if (far) this.pos.copy(to);
      this.to.copy(to);
      this.fromYaw = this.yaw;
      this.toYaw = this.yaw + turn(p.yaw - this.yaw);
      this.fromPitch = this.pitch;
      this.toPitch = p.pitch;
      this.at = performance.now();
      return far;
    }

    step(dt) {
      const k = Math.min(1, (performance.now() - this.at) / (POLL * 1.15));
      const before = this.pos.clone();
      this.pos.lerpVectors(this.from, this.to, k);
      this.yaw = this.fromYaw + (this.toYaw - this.fromYaw) * k;
      this.pitch = this.fromPitch + (this.toPitch - this.fromPitch) * k;
      const speed = dt > 0 ? Math.hypot(this.pos.x - before.x, this.pos.z - before.z) / (dt / 1000) : 0;
      this.swing += (Math.min(1, speed / 5) - this.swing) * Math.min(1, dt / 150);
      this.stride += (dt / 1000) * Math.min(speed, 7) * 2.4;
      // The body follows the head once it turns too far, or straight away while walking.
      const off = turn(this.yaw - this.bodyYaw);
      if (speed > 0.6) this.bodyYaw += off * Math.min(1, dt / 160);
      else if (Math.abs(off) > 45) this.bodyYaw += off - Math.sign(off) * 45;

      this.group.position.copy(this.pos);
      this.group.rotation.y = -this.bodyYaw * RAD;
      const j = this.joints;
      const s = Math.sin(this.stride) * this.swing * 0.9;
      j.head.rotation.set(this.pitch * RAD, -turn(this.yaw - this.bodyYaw) * RAD, 0);
      j.armR.rotation.x = s; j.armL.rotation.x = -s;
      j.legR.rotation.x = -s; j.legL.rotation.x = s;
    }
  }

  const turn = (deg) => ((((deg + 180) % 360) + 360) % 360) - 180;

  // ---- The camera ---------------------------------------------------------------------------------

  /** Stands in for BlueMap's controls: follows the player, takes no input. */
  class LockedCamera {
    constructor() {
      this.data = {};
      this.distance = 5;
      this.wanted = 5;
      this.checked = 0;
      this.jump = true;
      this.buried = false;
      this.ray = new Three.Raycaster();
    }

    start(manager) { this.manager = manager; }
    stop() {}

    /** The rendered ground around a point; BlueMap keeps one mesh per tile. */
    hit(map, from, dir, far) {
      const { translate, tileSize } = map.data.hires;
      const tiles = new Set();
      for (const d of [0, far]) {
        const x = Math.floor((from.x + dir.x * d - translate.x) / tileSize.x);
        const z = Math.floor((from.z + dir.z * d - translate.z) / tileSize.z);
        for (const tile of map.hiresTileManager.tiles.values()) if (tile.x === x && tile.z === z && tile.model) tiles.add(tile.model);
      }
      if (!tiles.size) return undefined;
      this.ray.set(from, dir);
      this.ray.near = 0;
      this.ray.far = far;
      this.ray.layers.enableAll();
      return this.ray.intersectObjects([...tiles], true)[0]?.distance ?? null;
    }

    update(dt, map) {
      const m = this.manager;
      const me = state.live?.player && actors.get(state.live.player.uuid);
      for (const a of actors.values()) a.step(dt);
      if (!me || !map?.isLoaded) return;
      app.mapViewer.redraw();
      // Past the edge of the drawn map there is haze instead of BlueMap's black void.
      const { skyColor, voidColor } = app.mapViewer.data.uniforms;
      voidColor.value.copy(skyColor.value).multiplyScalar(0.72);

      const eye = new Three.Vector3(me.pos.x, me.pos.y + EYE, me.pos.z);
      const yaw = me.yaw * RAD;
      const pitch = Math.max(-70, Math.min(80, me.pitch)) * RAD;
      const look = new Three.Vector3(-Math.sin(yaw) * Math.cos(pitch), -Math.sin(pitch), Math.cos(yaw) * Math.cos(pitch));

      const now = performance.now();
      if (now - this.checked > 180) {
        this.checked = now;
        const back = this.hit(map, eye, look.clone().negate(), 5.5);
        this.wanted = back == null ? 5 : Math.max(0.8, back - 0.4);
        // Caves are not on the map: no ground under the feet, but ground above the head.
        const below = this.hit(map, eye, new Three.Vector3(0, -1, 0), 12);
        const top = map.terrainHeightAt(eye.x, eye.z);
        if (below !== undefined && top !== false) this.buried = below === null && top > eye.y + 2;
        this.top = top;
      }

      if (this.buried) {
        // Looking down at the surface above the player; the map has nothing to show where they are.
        const y = this.top || eye.y;
        this.place(m, new Three.Vector3(eye.x, y, eye.z), 26, turn(me.bodyYaw - 180) * RAD, 0.75, dt);
      } else {
        this.place(m, eye, this.wanted, turn(me.yaw - 180) * RAD, Math.PI / 2 - pitch, dt);
      }
      me.group.visible = this.buried || this.distance > 1.4;
      say(this.buried ? 'underground' : 'ok');
    }

    place(m, at, distance, rotation, angle, dt) {
      // Pulling in is instant enough not to look through walls; moving back out is gentle.
      const k = this.jump ? 1 : Math.min(1, dt / (distance < this.distance ? 60 : 320));
      this.distance += (distance - this.distance) * k;
      this.jump = false;
      m.position.copy(at);
      m.distance = this.distance;
      m.rotation = rotation;
      m.angle = Math.max(0.05, Math.min(Math.PI - 0.05, angle));
      m.tilt = 0;
      m.ortho = 0;
    }
  }

  // ---- Live data ----------------------------------------------------------------------------------

  async function poll() {
    const name = state.name;
    if (name && !document.hidden && !state.switching) {
      const res = await fetch(`live?name=${encodeURIComponent(name)}`).catch(() => null);
      const live = res?.ok ? await res.json().catch(() => null) : null;
      if (name === state.name) await apply(live);
    }
    setTimeout(poll, POLL);
  }

  async function apply(live) {
    if (!live) return say('offline');
    if (!live.player) {
      state.live = null;
      for (const a of actors.values()) a.remove();
      actors.clear();
      return say('hidden');
    }
    if (app.mapViewer.map?.data.id !== live.map) {
      say('loading');
      state.switching = true;
      for (const a of actors.values()) a.remove();
      actors.clear();
      app.mapViewer.controlsManager.position.set(live.player.x, live.player.y, live.player.z);
      await app.switchMap(live.map, false).catch(() => {});
      quiet();
      state.switching = false;
      cam.jump = true;
    }
    const seen = [live.player, ...live.near];
    for (const p of seen) {
      const a = actors.get(p.uuid);
      if (a) {
        if (a.aim(p) && p === live.player) cam.jump = true;
      } else actors.set(p.uuid, new Actor(p));
    }
    for (const [uuid, a] of actors) {
      if (seen.some((p) => p.uuid === uuid)) continue;
      a.remove();
      actors.delete(uuid);
    }
    state.live = live;
    const m = app.mapViewer.controlsManager;
    if (m.controls !== cam) m.controls = cam;
  }

  /** BlueMap's own live updates (players, markers) are not served here; stop it from asking. */
  function quiet() {
    app.mapEventSource?.close();
    app.playerMarkerManager?.dispose();
    app.markerFileManager?.dispose();
  }

  async function begin() {
    // BlueMap sets its controls while loading; the camera takes over once that is finished.
    while (!window.bluemap?.updateLoop || !window.BlueMap?.Three) await new Promise((r) => setTimeout(r, 100));
    app = window.bluemap;
    Three = window.BlueMap.Three;
    window.removeEventListener('hashchange', app.loadPageAddress);
    app.updatePageAddress = () => {};
    root = new Three.Group();
    app.mapViewer.markers.add(root);
    cam = new LockedCamera();
    app.mapViewer.controlsManager.controls = cam;
    quiet();
    parent.postMessage({ type: 'srvmc-watch', status: 'ready' }, location.origin);
    void poll();
  }
  void begin();
})();
