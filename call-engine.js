const DEFAULT_ICE_SERVERS = [{ urls: 'stun:stun.cloudflare.com:3478' }];
const SIGNAL_TYPES = new Set(['invite', 'accept', 'reject', 'cancel', 'hangup', 'offer', 'answer', 'ice']);
const TERMINAL_PHASES = new Set(['ended', 'rejected', 'cancelled', 'failed']);
const MAX_SEEN_SIGNALS = 512;
const MAX_QUEUED_ICE = 128;

function randomId(cryptoObject) {
  if (cryptoObject?.randomUUID) return cryptoObject.randomUUID();
  const bytes = new Uint8Array(16);
  if (!cryptoObject?.getRandomValues) throw new Error('A secure random UUID source is required.');
  cryptoObject.getRandomValues(bytes);
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = [...bytes].map((n) => n.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function validId(value) {
  return typeof value === 'string' && value.length > 0 && value.length <= 200;
}

function stopStream(stream) {
  try { for (const track of stream?.getTracks?.() ?? []) track.stop(); } catch { /* best-effort cleanup */ }
}

/** Browser-only audio-call engine. Security authorization remains the server's responsibility. */
export class CallEngine {
  constructor({ auth, signaling, onState = () => {}, mediaDevices, RTCPeerConnection, MediaStream, document, crypto, iceServers = DEFAULT_ICE_SERVERS, ringTimeoutMs = 60_000, disconnectGraceMs = 15_000 } = {}) {
    if (!auth || typeof auth.getUserId !== 'function') throw new TypeError('auth.getUserId() is required');
    if (!signaling || typeof signaling.subscribe !== 'function' || typeof signaling.send !== 'function' || typeof signaling.createCall !== 'function') {
      throw new TypeError('signaling.createCall(), subscribe(), and send() are required');
    }
    this.auth = auth;
    this.signaling = signaling;
    this.onState = onState;
    this.mediaDevices = mediaDevices ?? globalThis.navigator?.mediaDevices;
    this.PeerConnection = RTCPeerConnection ?? globalThis.RTCPeerConnection;
    this.MediaStream = MediaStream ?? globalThis.MediaStream;
    this.document = document ?? globalThis.document;
    this.crypto = crypto ?? globalThis.crypto;
    this.iceServers = validateIceServers(iceServers);
    this.ringTimeoutMs = ringTimeoutMs;
    this.disconnectGraceMs = disconnectGraceMs;
    this.session = null;
    this.retiredCalls = new Set();
    this.phase = 'idle';
    this.detail = null;
    this.audioElement = null;
    this.remoteStream = null;
    this.stopped = false;
    this.accountId = null;
    this.subscription = null;
    this.authSubscription = null;
    this.signalQueue = Promise.resolve();
    this.ready = this._initialize();
  }

  async _initialize() {
    this.accountId = await this.auth.getUserId();
    if (this.stopped) { this.accountId = null; return this; }
    if (!validId(this.accountId)) throw new Error('Authenticated user id is unavailable.');
    this._subscribeSignals();
    if (typeof this.auth.onChange === 'function') {
      this.authSubscription = this.auth.onChange((newId) => { void this._accountChanged(newId); });
    }
    return this;
  }

  getState() {
    return Object.freeze({ phase: this.phase, callId: this.session?.callId ?? null, generation: this.session?.generation ?? null,
      peerId: this.session?.peerId ?? null, direction: this.session?.direction ?? null, detail: this.detail,
      muted: Boolean(this.session && !this.session.closed && this.session.muted),
      audioPlaybackBlocked: Boolean(this.session?.audioPlaybackBlocked) });
  }

  _subscribeSignals() {
    this.subscription = this.signaling.subscribe((message) => {
      this._queueSignal(message);
    });
  }

  _queueSignal(message) {
    this.signalQueue = this.signalQueue.then(() => this._receive(message)).catch((error) => this._handleAsyncError(error));
    return this.signalQueue;
  }

  _publish(phase = this.phase, detail = this.detail) {
    this.phase = phase;
    this.detail = detail;
    try { this.onState(this.getState()); } catch { /* observer errors must not break call cleanup */ }
  }

  async start(targetUserId, targetContext = null) {
    await this.ready;
    await this._assertCurrentAccount();
    this._assertLiveAccount();
    if (!validId(targetUserId) || targetUserId === this.accountId) throw new TypeError('targetUserId must identify another account');
    if (this._hasLiveSession()) throw new Error('A call is already active.');
    if (!this.mediaDevices?.getUserMedia || !this.PeerConnection) throw new Error('This browser does not support audio calling.');
    const stableTarget = targetContext && typeof targetContext === 'object' ? Object.freeze({ ...targetContext }) : null;
    if (stableTarget?.id && stableTarget.id !== targetUserId) throw new TypeError('targetContext.id must match targetUserId');
    const session = this._newSession({ callId: null, generation: randomId(this.crypto), peerId: targetUserId, direction: 'outgoing', role: 'caller', target: stableTarget });
    this.session = session;
    this._publish('requesting-media', null);
    try {
      session.localStream = await this.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true }, video: false });
      if (!this._isCurrent(session)) { this._releaseLocalStream(session); return this.getState(); }
      const beforeCreateUserId = await this.auth.getUserId();
      if (beforeCreateUserId !== session.ownerId) {
        await this._accountChanged(beforeCreateUserId);
        this._releaseLocalStream(session);
        throw new Error('Authenticated user changed during call setup.');
      }
      session.creatingCall = true;
      const result = await this.signaling.createCall({ calleeId: targetUserId, generation: session.generation, target: session.target, isCurrent: () => this._isCurrent(session) });
      // SQL candidate has no generation column; call_id is the shared immutable engine generation.
      if (!result || !validId(result.callId) || result.callerId !== session.ownerId || result.calleeId !== targetUserId || !validId(result.generation)) {
        session.creatingCall = false;
        throw new Error('The signaling adapter returned inconsistent call metadata.');
      }
      session.generation = result.generation;
      session.creatingCall = false;
      const currentId = await this.auth.getUserId();
      if (currentId !== session.ownerId && this._isCurrent(session)) await this._accountChanged(currentId);
      if (!this._isCurrent(session)) {
        this._releaseLocalStream(session);
        this._sendOrphanCancel(session, result);
        return this.getState();
      }
      session.callId = result.callId;
      this._createPeerConnection(session);
      this._armRingTimeout(session);
      this._publish('calling', null);
      const earlySignals = session.pendingSignals.splice(0);
      session.pendingSignalIds.clear();
      for (const message of earlySignals) this._queueSignal(message);
      return this.getState();
    } catch (error) {
      if (this._isCurrent(session)) {
        if (session.callId) this._sendTerminal(session, 'cancel');
        this._terminate(session, 'failed', this._errorDetail(error));
      }
      throw error;
    }
  }

  async accept() {
    await this.ready;
    await this._assertCurrentAccount();
    this._assertLiveAccount();
    const session = this.session;
    if (!session || session.direction !== 'incoming' || this.phase !== 'incoming') throw new Error('There is no incoming call to accept.');
    if (!this.mediaDevices?.getUserMedia || !this.PeerConnection) {
      const error = new Error('This browser does not support audio calling.');
      this._sendTerminal(session, 'reject');
      this._terminate(session, 'failed', 'audio-calling-unavailable');
      throw error;
    }
    this._publish('requesting-media', null);
    try {
      session.localStream = await this.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true }, video: false });
      if (!this._isCurrent(session)) { this._releaseLocalStream(session); return this.getState(); }
      this._createPeerConnection(session);
      await this._send(session, 'accept');
      if (this._isCurrent(session)) this._publish('connecting', null);
      return this.getState();
    } catch (error) {
      if (this._isCurrent(session)) {
        this._sendTerminal(session, 'reject');
        this._terminate(session, 'failed', this._errorDetail(error));
      }
      throw error;
    }
  }

  async reject() {
    await this.ready;
    await this._assertCurrentAccount();
    const session = this.session;
    if (!session || session.direction !== 'incoming') throw new Error('There is no incoming call to reject.');
    this._sendTerminal(session, 'reject');
    if (this._isCurrent(session)) this._terminate(session, 'rejected', null);
  }

  async cancel() {
    await this.ready;
    await this._assertCurrentAccount();
    const session = this.session;
    if (!session || session.direction !== 'outgoing' || !this._hasLiveSession()) throw new Error('There is no outgoing call to cancel.');
    this._sendTerminal(session, 'cancel');
    if (this._isCurrent(session)) this._terminate(session, 'cancelled', null);
  }

  async hangup() {
    await this.ready;
    await this._assertCurrentAccount();
    const session = this.session;
    if (!session || !this._hasLiveSession()) return false;
    this._sendTerminal(session, 'hangup');
    if (this._isCurrent(session)) this._terminate(session, 'ended', null);
    return true;
  }

  async end() { return this.hangup(); }

  async setMuted(muted) {
    const session = this.session;
    await this.ready;
    await this._assertCurrentAccount();
    if (!this._isCurrent(session) || !['connected', 'reconnecting'].includes(this.phase)) {
      throw new Error('لا توجد مكالمة صوتية نشطة.');
    }
    const tracks = (session.localStream?.getAudioTracks?.() ?? []).filter((track) => track.readyState === 'live');
    if (!tracks.length) throw new Error('الميكروفون غير متاح.');
    for (const track of tracks) track.enabled = !muted;
    if (!tracks.every((track) => track.enabled === !muted)) throw new Error('تعذر تحديث حالة الميكروفون.');
    session.muted = Boolean(muted);
    this._publish(this.phase, this.detail);
    return session.muted;
  }

  setAudioElement(element) {
    const nextElement = element ?? null;
    if (this.audioElement && this.audioElement !== nextElement) {
      try { this.audioElement.pause?.(); this.audioElement.srcObject = null; } catch { /* best-effort handoff */ }
    }
    this.audioElement = nextElement;
    if (this.audioElement) {
      this.audioElement.autoplay = true;
      this.audioElement.playsInline = true;
      if (this.remoteStream) this.audioElement.srcObject = this.remoteStream;
      void this._playRemote();
    }
  }

  async resumeAudioPlayback() {
    await this.ready;
    if (!this.audioElement || !this.remoteStream) return false;
    return this._playRemote();
  }

  async _playRemote() {
    const session = this.session;
    if (!this.audioElement || !this.remoteStream) return false;
    try {
      this.audioElement.srcObject = this.remoteStream;
      await this.audioElement.play();
      if (this._isCurrent(session)) { session.audioPlaybackBlocked = false; this._publish(this.phase, null); }
      return true;
    } catch (error) {
      if (this._isCurrent(session)) { session.audioPlaybackBlocked = true; this._publish(this.phase, 'audio-playback-blocked'); }
      return false;
    }
  }

  async _receive(message) {
    if (this.stopped) return;
    await this.ready;
    if (this.stopped) return;
    const selfId = await this.auth.getUserId();
    if (selfId !== this.accountId) { await this._accountChanged(selfId); return; }
    if (!this._validEnvelope(message, selfId)) return;
    if (message.type === 'invite') return this._receiveInvite(message);
    const session = this.session;
    if (session && this._isCurrent(session) && session.direction === 'outgoing' && session.creatingCall && !session.callId &&
        message.generation === session.generation && message.fromUserId === session.peerId) {
      if (session.pendingSignalIds.has(message.signalId)) return;
      if (session.pendingSignals.length >= MAX_QUEUED_ICE) return;
      session.pendingSignalIds.add(message.signalId);
      session.pendingSignals.push(message);
      return;
    }
    if (!session || !this._isCurrent(session) || !session.callId || message.callId !== session.callId || message.generation !== session.generation || message.fromUserId !== session.peerId) return;
    if (session.seenSignalIds.has(message.signalId)) return;
    session.seenSignalIds.add(message.signalId);
    if (session.seenSignalIds.size > MAX_SEEN_SIGNALS) session.seenSignalIds.delete(session.seenSignalIds.values().next().value);
    switch (message.type) {
      case 'accept':
        if (session.role !== 'caller' || this.phase !== 'calling') return;
        this._clearTimer(session, 'ringTimer');
        this._publish('connecting', null);
        await this._makeOffer(session);
        break;
      case 'reject': this._terminate(session, 'rejected', null); break;
      case 'cancel': this._terminate(session, 'cancelled', null); break;
      case 'hangup': this._terminate(session, 'ended', null); break;
      case 'offer': await this._receiveOffer(session, message.payload); break;
      case 'answer': await this._receiveAnswer(session, message.payload); break;
      case 'ice': await this._receiveIce(session, message.payload); break;
    }
  }

  _receiveInvite(message) {
    if (message.toUserId !== this.accountId || message.fromUserId === this.accountId || !validId(message.callId) || !validId(message.generation)) return;
    if (this.retiredCalls.has(`${message.callId}:${message.generation}`)) return;
    if (this._hasLiveSession()) return;
    const session = this._newSession({ callId: message.callId, generation: message.generation, peerId: message.fromUserId, direction: 'incoming', role: 'callee' });
    session.seenSignalIds.add(message.signalId);
    this.session = session;
    this._armRingTimeout(session);
    this._publish('incoming', null);
  }

  _validEnvelope(message, selfId) {
    return Boolean(message && SIGNAL_TYPES.has(message.type) && validId(message.signalId) && validId(message.fromUserId) &&
      validId(message.toUserId) && message.toUserId === selfId && message.fromUserId !== selfId &&
      (message.type === 'invite' || (validId(message.callId) && validId(message.generation))));
  }

  async _makeOffer(session) {
    if (!this._isCurrent(session) || session.offerStarted) return;
    session.offerStarted = true;
    const offer = await session.pc.createOffer();
    if (!this._isCurrent(session)) return;
    await session.pc.setLocalDescription(offer);
    if (!this._isCurrent(session)) return;
    await this._send(session, 'offer', session.pc.localDescription?.toJSON?.() ?? session.pc.localDescription);
  }

  async _receiveOffer(session, description) {
    if (!this._isCurrent(session) || session.role !== 'callee' || this.phase === 'incoming' || this.phase === 'requesting-media') return;
    if (!description || description.type !== 'offer' || session.remoteDescriptionSet) return;
    session.remoteDescriptionSet = true;
    await session.pc.setRemoteDescription(description);
    await this._drainIce(session);
    const answer = await session.pc.createAnswer();
    if (!this._isCurrent(session)) return;
    await session.pc.setLocalDescription(answer);
    if (!this._isCurrent(session)) return;
    await this._send(session, 'answer', session.pc.localDescription?.toJSON?.() ?? session.pc.localDescription);
    this._publish('connecting', null);
  }

  async _receiveAnswer(session, description) {
    if (!this._isCurrent(session) || session.role !== 'caller' || !session.offerStarted || session.remoteDescriptionSet) return;
    if (!description || description.type !== 'answer') return;
    session.remoteDescriptionSet = true;
    await session.pc.setRemoteDescription(description);
    await this._drainIce(session);
  }

  async _receiveIce(session, candidate) {
    if (!this._isCurrent(session) || session.phase === 'ended' || !candidate || typeof candidate !== 'object') return;
    const fingerprint = JSON.stringify(candidate);
    if (session.iceFingerprints.has(fingerprint)) return;
    session.iceFingerprints.add(fingerprint);
    if (!session.remoteDescriptionSet) {
      if (session.pendingIce.length >= MAX_QUEUED_ICE) throw new Error('Too many ICE candidates arrived before SDP.');
      session.pendingIce.push(candidate);
      return;
    }
    await session.pc.addIceCandidate(candidate);
  }

  async _drainIce(session) {
    const pending = session.pendingIce.splice(0);
    for (const candidate of pending) {
      if (!this._isCurrent(session)) return;
      await session.pc.addIceCandidate(candidate);
    }
  }

  _createPeerConnection(session) {
    if (!this.PeerConnection) throw new Error('RTCPeerConnection is unavailable.');
    session.pc = new this.PeerConnection({ iceServers: this.iceServers });
    for (const track of session.localStream?.getAudioTracks?.() ?? []) session.pc.addTrack(track, session.localStream);
    session.pc.ontrack = (event) => {
      if (!this._isCurrent(session)) return;
      const streams = event.streams ?? [];
      this.remoteStream = streams[0] ?? (this.MediaStream ? new this.MediaStream([event.track]) : null);
      if (this.audioElement && this.remoteStream) this.audioElement.srcObject = this.remoteStream;
      void this._playRemote();
    };
    session.pc.onicecandidate = (event) => {
      if (!event.candidate || !this._isCurrent(session) || !session.callId) return;
      void this._send(session, 'ice', event.candidate.toJSON?.() ?? event.candidate).catch((error) => this._handleAsyncError(error));
    };
    const connectionChanged = () => {
      if (!this._isCurrent(session)) return;
      const state = session.pc.connectionState;
      if (state === 'connected') {
        this._clearTimer(session, 'disconnectTimer');
        this._clearTimer(session, 'ringTimer');
        this._publish('connected', null);
      } else if (state === 'disconnected') {
        if (this.phase !== 'reconnecting') this._publish('reconnecting', null);
        if (!session.disconnectTimer) session.disconnectTimer = setTimeout(() => {
          if (this._isCurrent(session) && session.pc?.connectionState !== 'connected') this._terminate(session, 'failed', 'connection-lost');
        }, this.disconnectGraceMs);
      } else if (state === 'failed') {
        this._terminate(session, 'failed', 'connection-failed');
      }
    };
    session.pc.onconnectionstatechange = connectionChanged;
    session.pc.oniceconnectionstatechange = connectionChanged;
  }

  async _send(session, type, payload) {
    if (!this._isCurrent(session) || !session.callId) return;
    const currentId = await this.auth.getUserId();
    if (currentId !== this.accountId || !this._isCurrent(session)) { await this._accountChanged(currentId); return; }
    const envelope = { type, callId: session.callId, generation: session.generation, fromUserId: this.accountId,
      toUserId: session.peerId, signalId: randomId(this.crypto) };
    if (payload !== undefined) envelope.payload = payload;
    await this.signaling.send(envelope);
  }

  _sendTerminal(session, type) {
    if (!this._isCurrent(session) || !session.callId) return;
    const envelope = { type, callId: session.callId, generation: session.generation, fromUserId: this.accountId,
      toUserId: session.peerId, signalId: randomId(this.crypto) };
    void Promise.resolve().then(() => this.auth.getUserId()).then((currentId) => {
      if (currentId === this.accountId) return this.signaling.send(envelope);
      return undefined;
    }).catch(() => {});
  }

  _newSession({ callId, generation, peerId, direction, role, target = null }) {
    return { callId, generation, peerId, direction, role, ownerId: this.accountId, localStream: null, pc: null, pendingIce: [], iceFingerprints: new Set(),
      seenSignalIds: new Set(), pendingSignals: [], pendingSignalIds: new Set(), creatingCall: false,
      remoteDescriptionSet: false, offerStarted: false, ringTimer: null, disconnectTimer: null,
      audioPlaybackBlocked: false, muted: false, closed: false, target };
  }

  _armRingTimeout(session) {
    session.ringTimer = setTimeout(() => {
      if (this._isCurrent(session) && ['calling', 'incoming'].includes(this.phase)) {
        this._sendTerminal(session, session.direction === 'incoming' ? 'reject' : 'cancel');
        this._terminate(session, 'failed', 'no-answer');
      }
    }, this.ringTimeoutMs);
  }

  _clearTimer(session, name) {
    if (session?.[name]) clearTimeout(session[name]);
    if (session) session[name] = null;
  }

  _terminate(session, phase, detail) {
    if (!session || session.closed) return;
    session.closed = true;
    if (session.callId && session.generation) {
      this.retiredCalls.add(`${session.callId}:${session.generation}`);
      if (this.retiredCalls.size > MAX_SEEN_SIGNALS) this.retiredCalls.delete(this.retiredCalls.values().next().value);
    }
    this._clearTimer(session, 'ringTimer');
    this._clearTimer(session, 'disconnectTimer');
    try {
      if (session.pc) {
        session.pc.ontrack = null; session.pc.onicecandidate = null;
        session.pc.onconnectionstatechange = null; session.pc.oniceconnectionstatechange = null;
        session.pc.close();
      }
    } catch { /* best-effort cleanup */ }
    this._releaseLocalStream(session);
    stopStream(this.remoteStream);
    this.remoteStream = null;
    if (this.audioElement) { try { this.audioElement.pause?.(); this.audioElement.srcObject = null; } catch { /* best-effort */ } }
    if (this.session === session) this._publish(phase, detail);
  }

  _isCurrent(session) { return Boolean(session && this.session === session && !session.closed); }

  _releaseLocalStream(session) {
    if (!session?.localStream) return;
    const stream = session.localStream;
    session.localStream = null;
    stopStream(stream);
  }

  _sendOrphanCancel(session, result) {
    const envelope = { type: 'cancel', callId: result.callId, generation: session.generation,
      fromUserId: result.callerId,
      toUserId: result.calleeId, signalId: randomId(this.crypto) };
    if (envelope.fromUserId !== session.ownerId) return;
    void Promise.resolve().then(() => this.auth.getUserId()).then((currentId) => {
      if (currentId === envelope.fromUserId) return this.signaling.send(envelope);
      return undefined;
    }).catch(() => {});
  }

  _hasLiveSession() { return Boolean(this.session && !this.session.closed && !TERMINAL_PHASES.has(this.phase)); }
  _assertLiveAccount() {
    if (this.stopped) throw new Error('Call engine has been disposed.');
    if (!validId(this.accountId)) throw new Error('Authenticated user id is unavailable.');
  }

  async _assertCurrentAccount() {
    const currentId = await this.auth.getUserId();
    if (currentId !== this.accountId) await this._accountChanged(currentId);
    this._assertLiveAccount();
  }

  _errorDetail(error) {
    if (error?.name === 'NotAllowedError' || error?.name === 'PermissionDeniedError') return 'microphone-permission-denied';
    if (error?.name === 'NotFoundError' || error?.name === 'DevicesNotFoundError') return 'microphone-unavailable';
    if (error?.name === 'NotReadableError') return 'microphone-in-use-or-unavailable';
    return error?.message || 'call-failed';
  }

  _handleAsyncError(error) {
    const session = this.session;
    if (session && this._isCurrent(session)) this._terminate(session, 'failed', this._errorDetail(error));
  }

  async _accountChanged(newId) {
    if (newId === this.accountId) return;
    const old = this.session;
    if (old) this._terminate(old, 'ended', 'account-changed');
    this.session = null;
    this.accountId = validId(newId) ? newId : null;
    try { if (typeof this.subscription === 'function') this.subscription(); else this.subscription?.unsubscribe?.(); } catch { /* best-effort */ }
    this.subscription = null;
    if (!this.stopped && this.accountId) this._subscribeSignals();
    if (!this.stopped) this._publish('idle', 'account-changed');
  }

  async dispose() {
    if (this.stopped) return;
    this.stopped = true;
    if (this.session) this._terminate(this.session, 'ended', 'disposed');
    this.session = null;
    try { if (typeof this.subscription === 'function') this.subscription(); else this.subscription?.unsubscribe?.(); } catch { /* best-effort */ }
    try { if (typeof this.authSubscription === 'function') this.authSubscription(); else this.authSubscription?.unsubscribe?.(); } catch { /* best-effort */ }
    this.subscription = null;
    this.authSubscription = null;
    this._publish('idle', 'disposed');
  }
}

function validateIceServers(servers) {
  if (!Array.isArray(servers)) throw new TypeError('iceServers must be an array');
  for (const server of servers) {
    const urls = Array.isArray(server?.urls) ? server.urls : [server?.urls];
    if (!urls.length || urls.some((url) => typeof url !== 'string' || !/^(stun|stuns|turn|turns):/i.test(url))) {
      throw new TypeError('ICE server URLs must use stun:, stuns:, turn:, or turns:');
    }
  }
  return servers.map((server) => ({ ...server, urls: Array.isArray(server.urls) ? [...server.urls] : server.urls }));
}

export { DEFAULT_ICE_SERVERS };
