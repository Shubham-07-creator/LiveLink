import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { startSignalingTestServer } from './setupSocketServer.js';

describe('Signaling Layer: Host Controls, Waiting Room & Succession', () => {
  let signaling;

  beforeAll(async () => {
    signaling = await startSignalingTestServer();
  });

  afterAll(async () => {
    await signaling.teardown();
  });

  it('rejects host actions from non-host sockets with host-action-error', async () => {
    // Valid room code using unambiguous alphabet [2-9a-km-z]
    const roomCode = 'kmpq-wxyz-2345';
    const hostClient = await signaling.createClient();
    const guestClient = await signaling.createClient();

    // Host joins first
    const hostJoin = signaling.waitForEvent(hostClient, 'user-joined');
    hostClient.emit('join-call', roomCode, 'HostUser', null, null);
    await hostJoin;

    // Guest joins second
    const guestJoin = signaling.waitForEvent(guestClient, 'user-joined');
    guestClient.emit('join-call', roomCode, 'GuestUser', null, null);
    await guestJoin;

    // Guest attempts unauthorized host actions
    const unauthorizedActions = [
      { event: 'lock-room', payload: true },
      { event: 'mute-participant', payload: hostClient.id },
      { event: 'mute-all', payload: null },
      { event: 'remove-participant', payload: hostClient.id },
      { event: 'spotlight-participant', payload: guestClient.id },
      { event: 'admit-user', payload: 'some-socket-id' },
      { event: 'deny-user', payload: 'some-socket-id' }
    ];

    for (const act of unauthorizedActions) {
      const errPromise = signaling.waitForEvent(guestClient, 'host-action-error');
      guestClient.emit(act.event, act.payload);
      const errMsg = await errPromise;
      expect(typeof errMsg === 'string' ? errMsg : errMsg?.message).toMatch(/Only the host|host/i);
    }

    hostClient.disconnect();
    guestClient.disconnect();
  });

  it('handles waiting room admission and denial when room is locked', async () => {
    const roomCode = 'bcde-fghj-3456';
    const hostClient = await signaling.createClient();

    const hostJoin = signaling.waitForEvent(hostClient, 'user-joined');
    hostClient.emit('join-call', roomCode, 'HostUser', null, null);
    await hostJoin;

    // Host locks the room
    const lockBroadcast = signaling.waitForEvent(hostClient, 'room-lock-changed');
    hostClient.emit('lock-room', true);
    const lockRes = await lockBroadcast;
    expect(lockRes.isLocked).toBe(true);

    // Guest 1 attempts to join locked room -> placed in waiting room
    const guest1 = await signaling.createClient();
    const waitingPromise = signaling.waitForEvent(guest1, 'waiting-for-admission');
    const hostWaitUpdatePromise = signaling.waitForEvent(hostClient, 'waiting-users-list');

    guest1.emit('join-call', roomCode, 'WaitingGuest1', null, null);

    const waitInfo = await waitingPromise;
    expect(waitInfo.message).toMatch(/wait/i);

    const hostWaitList = await hostWaitUpdatePromise;
    expect(Array.isArray(hostWaitList)).toBe(true);
    expect(hostWaitList.some(u => u.socketId === guest1.id)).toBe(true);

    // Host admits Guest 1
    const admitPromise = signaling.waitForEvent(guest1, 'admission-granted');
    hostClient.emit('admit-user', guest1.id);
    await admitPromise;

    // Guest 2 attempts to join -> placed in waiting room -> Host denies
    const guest2 = await signaling.createClient();
    const waiting2Promise = signaling.waitForEvent(guest2, 'waiting-for-admission');
    guest2.emit('join-call', roomCode, 'DeniedGuest2', null, null);
    await waiting2Promise;

    const deniedPromise = signaling.waitForEvent(guest2, 'admission-denied');
    hostClient.emit('deny-user', guest2.id);
    const deniedInfo = await deniedPromise;
    expect(deniedInfo.message).toMatch(/declined|denied/i);

    hostClient.disconnect();
    guest1.disconnect();
    guest2.disconnect();
  });

  it('promotes next participant to host when current host leaves (host succession)', async () => {
    const roomCode = 'rstu-vwxy-4567';
    const hostClient = await signaling.createClient();
    const guestClient = await signaling.createClient();

    const hostJoin = signaling.waitForEvent(hostClient, 'user-joined');
    hostClient.emit('join-call', roomCode, 'InitialHost', null, null);
    await hostJoin;

    const guestJoin = signaling.waitForEvent(guestClient, 'user-joined');
    guestClient.emit('join-call', roomCode, 'NextHostCandidate', null, null);
    await guestJoin;

    // Host disconnects
    const hostChangedPromise = signaling.waitForEvent(guestClient, 'host-changed');
    hostClient.disconnect();

    const newHostEvent = await hostChangedPromise;
    // Guest should now be promoted to host
    expect(newHostEvent.hostSocketId).toBe(guestClient.id);

    // Guest can now successfully execute host actions without error
    const lockBroadcast = signaling.waitForEvent(guestClient, 'room-lock-changed');
    guestClient.emit('lock-room', true);
    const lockRes = await lockBroadcast;
    expect(lockRes.isLocked).toBe(true);

    guestClient.disconnect();
  });

  it('allows host to execute force-stop-video, spotlight, mute-all, toggle-ai-summary and end-meeting-for-all', async () => {
    const roomCode = 'host-exec-2345';
    const hostClient = await signaling.createClient();
    const guestClient = await signaling.createClient();

    const hostJoin = signaling.waitForEvent(hostClient, 'user-joined');
    hostClient.emit('join-call', roomCode, 'HostUser', null, null);
    await hostJoin;

    const guestJoin = signaling.waitForEvent(guestClient, 'user-joined');
    guestClient.emit('join-call', roomCode, 'GuestUser', null, null);
    await guestJoin;

    // 1. Host force-stop-video
    const forceVideoPromise = signaling.waitForEvent(guestClient, 'force-video-off');
    hostClient.emit('force-stop-video', guestClient.id);
    const videoOffEvent = await forceVideoPromise;
    expect(videoOffEvent.requestedBy).toBe('HostUser');

    // 2. Host spotlight participant
    const spotlightPromise = signaling.waitForEvent(guestClient, 'spotlight-changed');
    hostClient.emit('spotlight-participant', guestClient.id);
    const spotlightEvent = await spotlightPromise;
    expect(spotlightEvent.spotlightId).toBe(guestClient.id);

    // 3. Host mute all
    const muteAllPromise = signaling.waitForEvent(guestClient, 'force-mute');
    hostClient.emit('mute-all');
    const muteEvent = await muteAllPromise;
    expect(muteEvent.mutedBy).toBe('HostUser');

    // 4. Host toggle AI summary
    const aiPromise = signaling.waitForEvent(guestClient, 'ai-summary-status-changed');
    hostClient.emit('toggle-ai-summary', true);
    const aiEvent = await aiPromise;
    expect(aiEvent.enabled).toBe(true);

    // 5. Non-host cannot end-meeting-for-all
    const nonHostEndPromise = signaling.waitForEvent(guestClient, 'host-action-error');
    guestClient.emit('end-meeting-for-all');
    const nonHostEndErr = await nonHostEndPromise;
    expect(typeof nonHostEndErr === 'string' ? nonHostEndErr : nonHostEndErr?.message).toMatch(/Only the host/i);

    // 6. Host ends meeting for all
    const endForAllPromise = signaling.waitForEvent(guestClient, 'meeting-ended-by-host');
    hostClient.emit('end-meeting-for-all');
    const endEvent = await endForAllPromise;
    expect(endEvent.hostName).toBe('HostUser');

    hostClient.disconnect();
    guestClient.disconnect();
  });

  it('enforces host screen-share permissions and releases presenter lock when host kicks presenter', async () => {
    const roomCode = 'perm-pres-2345';
    const hostClient = await signaling.createClient();
    const guestClient = await signaling.createClient();

    const hostJoin = signaling.waitForEvent(hostClient, 'user-joined');
    hostClient.emit('join-call', roomCode, 'HostUser', null, null);
    await hostJoin;

    const guestJoin = signaling.waitForEvent(guestClient, 'user-joined');
    guestClient.emit('join-call', roomCode, 'GuestUser', null, null);
    await guestJoin;

    // 1. Host disables screen share for participants
    hostClient.emit('toggle-screen-share-permission', false);

    // 2. Guest attempts screen share -> rejected
    const rejectedPromise = signaling.waitForEvent(guestClient, 'screen-share-rejected');
    guestClient.emit('start-screen-share');
    const rejEvent = await rejectedPromise;
    expect(rejEvent.message).toMatch(/disabled by the meeting host/i);

    // 3. Host re-enables screen share
    hostClient.emit('toggle-screen-share-permission', true);

    // 4. Guest starts screen share -> approved
    const approvedPromise = signaling.waitForEvent(guestClient, 'screen-share-approved');
    guestClient.emit('start-screen-share');
    await approvedPromise;

    // 5. Host removes guest who is actively presenting -> screen lock is released immediately
    const presenterReleasePromise = signaling.waitForEvent(hostClient, 'screen-presenter-changed');
    hostClient.emit('remove-participant', guestClient.id);
    const releaseEvent = await presenterReleasePromise;
    expect(releaseEvent.presenterId).toBeNull();

    hostClient.disconnect();
    guestClient.disconnect();
  });

  it('ignores client-spoofed isAdmitted=true when room is locked (server-verified admission only)', async () => {
    const roomCode = 'wspf-test-2345';
    const hostClient = await signaling.createClient();
    const attackerClient = await signaling.createClient();

    const hostJoin = signaling.waitForEvent(hostClient, 'user-joined');
    hostClient.emit('join-call', roomCode, 'HostUser', null, null);
    await hostJoin;

    const lockPromise = signaling.waitForEvent(hostClient, 'room-lock-changed');
    hostClient.emit('lock-room', true);
    await lockPromise;

    // Client tries to bypass waiting room by sending 5th arg _clientAdmitted = true
    const waitingPromise = signaling.waitForEvent(attackerClient, 'waiting-for-admission');
    const hostNotifiedPromise = signaling.waitForEvent(hostClient, 'user-waiting');
    let joinedUnexpectedly = false;
    attackerClient.once('user-joined', () => { joinedUnexpectedly = true; });

    attackerClient.emit('join-call', roomCode, 'SpoofUser', null, null, true);
    const waitingPayload = await waitingPromise;
    const hostWaitPayload = await hostNotifiedPromise;

    expect(waitingPayload.message).toMatch(/locked/i);
    expect(hostWaitPayload.socketId).toBe(attackerClient.id);
    expect(joinedUnexpectedly).toBe(false);

    hostClient.disconnect();
    attackerClient.disconnect();
  });

  it('automatically unlocks private room after participant refresh/disconnect unless host manually locked it', async () => {
    const privateRoom = 'p-rfsh-2345-6789';
    const hostClient = await signaling.createClient();
    const guestA = await signaling.createClient();

    const hostJoin = signaling.waitForEvent(hostClient, 'user-joined');
    hostClient.emit('join-call', privateRoom, 'HostUser', null, null);
    await hostJoin;

    const guestAJoin = signaling.waitForEvent(guestA, 'user-joined');
    guestA.emit('join-call', privateRoom, 'GuestUser', null, null);
    await guestAJoin;

    // Wait briefly for server auto-lock at 2 users, then GuestA refreshes (disconnects)
    const guestLeftPromise = signaling.waitForEvent(hostClient, 'user-left');
    guestA.disconnect();
    await guestLeftPromise;

    // GuestB (same user refreshed) rejoins: should NOT get stuck in waiting-for-admission
    const guestB = await signaling.createClient();
    const guestBJoin = signaling.waitForEvent(guestB, 'user-joined');
    let placedInWaitingRoom = false;
    guestB.once('waiting-for-admission', () => { placedInWaitingRoom = true; });

    guestB.emit('join-call', privateRoom, 'GuestUserRefreshed', null, null);
    const joinedArgs = await guestBJoin;
    expect(Array.isArray(joinedArgs) ? joinedArgs[0] : joinedArgs).toBe(guestB.id);
    expect(placedInWaitingRoom).toBe(false);

    // Contrast: if Host explicitly locks manually, leaving preserves manual lock
    const manualLock = signaling.waitForEvent(hostClient, 'room-lock-changed');
    hostClient.emit('lock-room', true);
    await manualLock;

    const guestBLeft = signaling.waitForEvent(hostClient, 'user-left');
    guestB.disconnect();
    await guestBLeft;

    const guestC = await signaling.createClient();
    const waitPromise = signaling.waitForEvent(guestC, 'waiting-for-admission');
    guestC.emit('join-call', privateRoom, 'GuestLate', null, null);
    await waitPromise;

    hostClient.disconnect();
    guestC.disconnect();
  });

  it('notifies host with updated waiting-users-list when waiting user disconnects before admission', async () => {
    const roomCode = 'wdsc-test-2345';
    const hostClient = await signaling.createClient();
    const waiter = await signaling.createClient();

    const hostJoin = signaling.waitForEvent(hostClient, 'user-joined');
    hostClient.emit('join-call', roomCode, 'HostUser', null, null);
    await hostJoin;

    hostClient.emit('lock-room', true);
    const waitNotif = signaling.waitForEvent(hostClient, 'waiting-users-list');
    waiter.emit('join-call', roomCode, 'WaiterUser', null, null);
    const initialList = await waitNotif;
    expect(initialList).toHaveLength(1);

    const updatedListPromise = signaling.waitForEvent(hostClient, 'waiting-users-list');
    waiter.disconnect();
    const updatedList = await updatedListPromise;
    expect(updatedList).toEqual([]);

    hostClient.disconnect();
  });

  it('broadcasts toggle-media-state changes and includes roomMediaStatesMap on join-call', async () => {
    const roomCode = 'mdia-sync-2345';
    const peerA = await signaling.createClient();
    const peerB = await signaling.createClient();

    const joinA = signaling.waitForEvent(peerA, 'user-joined');
    peerA.emit('join-call', roomCode, 'PeerA', null, null, false, { audioEnabled: false, videoEnabled: true });
    await joinA;

    // PeerB joins and expects initial media state of PeerA in 9th arg of user-joined
    const joinBArgsPromise = new Promise((resolve) => {
      peerB.on('user-joined', (id, ...rest) => {
        if (id === peerB.id) resolve([id, ...rest]);
      });
    });
    peerB.emit('join-call', roomCode, 'PeerB', null, null, false, { audioEnabled: true, videoEnabled: false });
    const joinBArgs = await joinBArgsPromise;
    const mediaStatesMap = joinBArgs[8];
    expect(mediaStatesMap[peerA.id]).toEqual({ audioEnabled: false, videoEnabled: true });
    expect(mediaStatesMap[peerB.id]).toEqual({ audioEnabled: true, videoEnabled: false });

    // PeerA toggles camera off -> PeerB receives participant-media-changed
    const mediaChangePromise = signaling.waitForEvent(peerB, 'participant-media-changed');
    peerA.emit('toggle-media-state', { audioEnabled: true, videoEnabled: false });
    const changePayload = await mediaChangePromise;
    expect(changePayload).toEqual({
      socketId: peerA.id,
      audioEnabled: true,
      videoEnabled: false
    });

    peerA.disconnect();
    peerB.disconnect();
  });
});
