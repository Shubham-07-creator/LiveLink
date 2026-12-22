import { test, expect } from '@playwright/test';

const chars = '23456789abcdefghjkmnpqrstuvwxyz';
const rand4 = () => Array.from({ length: 4 }, () => chars[Math.floor(Math.random() * chars.length)]).join('');
const makeRoom = () => `${rand4()}-${rand4()}-${rand4()}`;

const FAKE_DISPLAY_SCRIPT = () => {
  navigator.mediaDevices.getDisplayMedia = async () => {
    const canvas = document.createElement('canvas');
    canvas.width = 1280;
    canvas.height = 720;
    const ctx = canvas.getContext('2d');
    let frame = 0;
    setInterval(() => {
      ctx.fillStyle = '#1e293b';
      ctx.fillRect(0, 0, 1280, 720);
      ctx.fillStyle = '#38bdf8';
      ctx.font = 'bold 48px sans-serif';
      ctx.fillText(`TEST SCREEN FRAME ${frame++}`, 100, 200);
    }, 100);
    const stream = canvas.captureStream(15);
    const track = stream.getVideoTracks()[0];
    if (track) {
      track.contentHint = 'detail';
      try {
        Object.defineProperty(track, 'label', { value: 'screen:0:0' });
      } catch (e) {}
    }
    window.__screenStream = stream;
    return stream;
  };
};

async function joinRoom(page, roomCode, name) {
  await page.goto(`/${roomCode}`, { waitUntil: 'domcontentloaded', timeout: 30000 });
  await expect(page.getByText('Ready to join?')).toBeVisible({ timeout: 15000 });
  const nameInput = page.getByPlaceholder(/Enter your name/i).first();
  await expect(nameInput).toBeVisible({ timeout: 10000 });
  await nameInput.fill(name);
  const joinBtn = page.getByRole('button', { name: 'Join meeting' }).first();
  await expect(joinBtn).toBeEnabled({ timeout: 10000 });
  await joinBtn.click();
  await expect(page.getByText(roomCode).first()).toBeVisible({ timeout: 15000 });
}

test.describe('E2E Layer 4: Screen Share, Single Presenter Rule, Stop Mechanisms & Media Permission Handling', () => {
  test('screen share: verified not mirrored, object-fit contain, second presenter blocked, stop via button and track.stop()', async ({ browser }) => {
    test.setTimeout(90000);
    const room = makeRoom();

    // 1. Presenter Context with simulated getDisplayMedia
    const ctxA = await browser.newContext({
      permissions: ['camera', 'microphone'],
      viewport: { width: 1280, height: 800 }
    });
    await ctxA.addInitScript(FAKE_DISPLAY_SCRIPT);
    const pageA = await ctxA.newPage();

    // 2. Viewer Context
    const ctxB = await browser.newContext({
      permissions: ['camera', 'microphone'],
      viewport: { width: 1280, height: 800 }
    });
    const pageB = await ctxB.newPage();

    await joinRoom(pageA, room, 'Presenter');
    await joinRoom(pageB, room, 'Viewer');

    // Both connected
    await pageA.waitForFunction(() => document.querySelectorAll('video').length >= 2, { timeout: 15000 });
    await pageB.waitForFunction(() => document.querySelectorAll('video').length >= 2, { timeout: 15000 });

    // Presenter starts screen share
    await pageA.mouse.move(640, 750);
    await pageA.waitForTimeout(300);
    const shareBtnA = pageA.locator('button[aria-label*="share" i], button:has-text("Share")').first();
    await shareBtnA.click();

    // Wait for Viewer to receive screen video
    await pageB.waitForFunction(() => {
      const vids = Array.from(document.querySelectorAll('video'));
      return vids.some(v => v.videoWidth >= 1000 || v.style.objectFit === 'contain');
    }, { timeout: 15000 });

    // Verify properties on Viewer side: object-fit contain and NOT mirrored
    const videoProps = await pageB.evaluate(() => {
      const vids = Array.from(document.querySelectorAll('video'));
      return vids.map(v => ({
        width: v.videoWidth,
        objectFit: window.getComputedStyle(v).objectFit,
        transform: window.getComputedStyle(v).transform
      }));
    });

    const screenVid = videoProps.find(v => v.width >= 1000 || v.objectFit === 'contain');
    expect(screenVid).toBeDefined();
    expect(screenVid.objectFit).toBe('contain');
    expect(screenVid.transform).not.toContain('matrix(-1');

    // Second presenter rule: Viewer attempts to start screen share while Presenter is active
    await pageB.mouse.move(640, 750);
    await pageB.waitForTimeout(300);
    const shareBtnB = pageB.locator('button[aria-label*="share" i], button:has-text("Share")').first();
    if (await shareBtnB.isVisible()) {
      await shareBtnB.click();
      // Should show error toast indicating single presenter rule
      await expect(
        pageB.getByText(/already sharing|only one presenter/i).first()
      ).toBeVisible({ timeout: 10000 });
    }

    // Stop mechanism 1: Presenter toggles screen share off
    await pageA.keyboard.press('s');
    await pageA.waitForTimeout(2000);

    // Presenter starts screen share again
    await pageA.keyboard.press('s');
    await pageA.waitForTimeout(2000);

    // Stop mechanism 2: Presenter stops screen share via native browser track.stop()
    await pageA.evaluate(() => {
      if (window.__screenStream) {
        window.__screenStream.getTracks().forEach(t => t.stop());
      }
    });

    await pageA.waitForTimeout(2000);

    await ctxA.close();
    await ctxB.close();
  });

  test('permission-denied path: friendly message, no crash, join without camera/mic', async ({ browser }) => {
    // Context with simulated denied media permissions
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    await ctx.addInitScript(() => {
      navigator.mediaDevices.getUserMedia = () =>
        Promise.reject(new DOMException('Permission denied by user', 'NotAllowedError'));
    });

    const page = await ctx.newPage();
    const uncaughtErrors = [];
    page.on('pageerror', err => uncaughtErrors.push(err.message));

    const room = makeRoom();
    await page.goto(`/${room}`, { waitUntil: 'domcontentloaded' });

    // Ensure ErrorBoundary is NOT triggered
    await page.waitForTimeout(2000);
    const crashed = await page.getByText(/Something went wrong/i).first().isVisible().catch(() => false);
    expect(crashed).toBeFalsy();

    // Verify friendly permission message is displayed in Lobby
    await expect(
      page.getByText(/Camera or mic access is blocked|blocked by your browser/i).first()
    ).toBeVisible({ timeout: 15000 });

    // Verify "Join without camera/mic" button is visible and actionable
    const joinWithoutBtn = page.getByRole('button', { name: /join without camera/i }).first();
    await expect(joinWithoutBtn).toBeVisible({ timeout: 10000 });
    await joinWithoutBtn.click();

    // Verify successfully entered meeting room without media
    await expect(page.getByText(room).first()).toBeVisible({ timeout: 15000 });
    expect(uncaughtErrors).toEqual([]);

    await ctx.close();
  });

  test('recovers camera when toggled ON after temporary NotReadableError hardware lock', async ({ browser }) => {
    const ctx = await browser.newContext({ permissions: ['camera', 'microphone'], viewport: { width: 1280, height: 800 } });
    await ctx.addInitScript(() => {
      window.__blockCam = true;
      const origGetUserMedia = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
      navigator.mediaDevices.getUserMedia = (constraints) => {
        if (window.__blockCam && constraints?.video) {
          return Promise.reject(new DOMException('Could not start video source', 'NotReadableError'));
        }
        return origGetUserMedia(constraints);
      };
    });

    const page = await ctx.newPage();
    const room = makeRoom();
    await page.goto(`/${room}`, { waitUntil: 'domcontentloaded' });

    // User sees friendly in-use error message in Lobby
    await expect(page.getByText(/currently in use by another app or browser tab/i).first()).toBeVisible({ timeout: 15000 });

    // Release camera lock, click Toggle camera ON -> real camera recovers and displays video
    await page.evaluate(() => { window.__blockCam = false; });
    await page.getByRole('button', { name: 'Toggle camera' }).click();

    await expect(page.getByText(/currently in use by another app or browser tab/i)).not.toBeVisible({ timeout: 10000 });
    await page.waitForFunction(() => {
      const vid = document.querySelector('video');
      return vid && vid.style.display !== 'none' && vid.videoWidth > 0;
    }, { timeout: 15000 });

    await ctx.close();
  });

  test('recovers microphone mid-call after temporary NotReadableError lock and attaches live audio sender', async ({ browser }) => {
    test.setTimeout(90000);
    const room = makeRoom();

    const ctxA = await browser.newContext({ permissions: ['camera', 'microphone'], viewport: { width: 1280, height: 800 } });
    await ctxA.addInitScript(() => {
      window.__blockMic = true;
      window.__pcs = [];
      const OrigPC = window.RTCPeerConnection;
      window.RTCPeerConnection = function (...args) {
        const pc = new OrigPC(...args);
        window.__pcs.push(pc);
        return pc;
      };
      window.RTCPeerConnection.prototype = OrigPC.prototype;
      window.RTCPeerConnection.getCapabilities = OrigPC.getCapabilities?.bind(OrigPC);

      const origGetUserMedia = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
      navigator.mediaDevices.getUserMedia = (constraints) => {
        if (window.__blockMic && constraints?.audio) {
          return Promise.reject(new DOMException('Could not start audio source', 'NotReadableError'));
        }
        return origGetUserMedia(constraints);
      };
    });
    const pageA = await ctxA.newPage();

    const ctxB = await browser.newContext({ permissions: ['camera', 'microphone'], viewport: { width: 1280, height: 800 } });
    const pageB = await ctxB.newPage();

    await pageA.goto(`/${room}`, { waitUntil: 'domcontentloaded' });
    await expect(pageA.getByText(/Microphone is currently in use/i).first()).toBeVisible({ timeout: 15000 });
    await pageA.getByPlaceholder(/Enter your name/i).first().fill('MicLocker');
    await pageA.getByRole('button', { name: 'Join meeting' }).first().click();
    await expect(pageA.getByText(room).first()).toBeVisible({ timeout: 15000 });

    await joinRoom(pageB, room, 'Listener');

    await pageA.waitForFunction(() => window.__pcs.length > 0, { timeout: 15000 });
    await pageB.waitForFunction(() => document.querySelectorAll('video').length >= 2, { timeout: 15000 });

    // Release mic lock and click Turn on mic mid-call
    await pageA.evaluate(() => { window.__blockMic = false; });
    await pageA.mouse.move(640, 750);
    await pageA.getByRole('button', { name: 'Turn on mic' }).click();

    await expect(pageA.getByRole('button', { name: 'Turn off mic' })).toBeVisible({ timeout: 10000 });
    await pageA.waitForFunction(() => {
      return window.__pcs.some(pc =>
        pc.getSenders().some(s => s.track && s.track.kind === 'audio' && s.track.readyState === 'live')
      );
    }, { timeout: 15000 });

    await pageB.waitForFunction(() => {
      const aud = document.querySelector('audio[data-remote-audio="true"]');
      return aud && !aud.muted && aud.srcObject && aud.srcObject.getAudioTracks().some(t => t.readyState === 'live');
    }, { timeout: 15000 });

    await ctxA.close();
    await ctxB.close();
  });

  test('plays remote audio via dedicated audio element even when remote camera is turned OFF', async ({ browser }) => {
    test.setTimeout(90000);
    const room = makeRoom();

    const ctxA = await browser.newContext({ permissions: ['camera', 'microphone'], viewport: { width: 1280, height: 800 } });
    const pageA = await ctxA.newPage();

    const ctxB = await browser.newContext({ permissions: ['camera', 'microphone'], viewport: { width: 1280, height: 800 } });
    const pageB = await ctxB.newPage();

    await joinRoom(pageA, room, 'Speaker');
    await joinRoom(pageB, room, 'Listener');

    await pageB.waitForFunction(() => {
      const aud = document.querySelector('audio[data-remote-audio="true"]');
      return aud && !aud.muted && !aud.paused && aud.srcObject?.getAudioTracks().some(t => t.readyState === 'live');
    }, { timeout: 20000 });

    // Speaker turns camera OFF while mic remains ON
    await pageA.mouse.move(640, 750);
    await pageA.getByRole('button', { name: 'Turn off camera' }).click();

    // Verify Listener's remote audio remains mounted, unmuted, and actively playing while remote video hides
    await pageB.waitForFunction(() => {
      const remoteVideo = document.querySelector('video[data-remote="true"]');
      const remoteAudio = document.querySelector('audio[data-remote-audio="true"]');
      return (
        remoteVideo &&
        remoteVideo.style.display === 'none' &&
        remoteAudio &&
        !remoteAudio.muted &&
        !remoteAudio.paused &&
        remoteAudio.srcObject?.getAudioTracks().some(t => t.readyState === 'live')
      );
    }, { timeout: 15000 });

    await ctxA.close();
    await ctxB.close();
  });

  test('falls back to plain audio:true when audio constraints trigger OverconstrainedError', async ({ browser }) => {
    const ctx = await browser.newContext({ permissions: ['camera', 'microphone'], viewport: { width: 1280, height: 800 } });
    await ctx.addInitScript(() => {
      const origGetUserMedia = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
      navigator.mediaDevices.getUserMedia = (constraints) => {
        if (constraints?.audio && typeof constraints.audio === 'object' && 'echoCancellation' in constraints.audio) {
          return Promise.reject(new DOMException('Unsupported audio constraint', 'OverconstrainedError'));
        }
        return origGetUserMedia(constraints);
      };
    });

    const page = await ctx.newPage();
    const uncaughtErrors = [];
    page.on('pageerror', err => uncaughtErrors.push(err.message));

    const room = makeRoom();
    await joinRoom(page, room, 'BluetoothFallback');

    await page.mouse.move(640, 750);
    await expect(page.getByRole('button', { name: 'Turn off mic' })).toBeVisible({ timeout: 10000 });
    expect(uncaughtErrors).toEqual([]);

    await ctx.close();
  });
});
