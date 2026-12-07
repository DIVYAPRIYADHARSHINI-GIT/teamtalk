// Real one-to-one browser calls and in-app meeting invitations. No external meeting links,
// recording or automatic media capture. Permission is requested by explicit Start/Accept only.
import { CalendarClock, CalendarPlus, Download, Mic, MicOff, Phone, PhoneOff, Video, VideoOff } from 'lucide-react';
import { useEffect, useLayoutEffect, useRef, useState, type FormEvent } from 'react';
import { create } from 'zustand';
import { api, errorMessage } from '../lib/api.ts';
import { onCollaborationEvent } from '../lib/collaboration-events.ts';
import { dmPeers, formatFull, toLocalInput } from '../lib/format.ts';
import { saveBlob } from '../lib/images.ts';
import { askConfirm, useApp } from '../store/store.ts';
import { acceptCall, connectCalling, declineCall, dismissCallNotice, finishCall, isLiveCall, ownCallTab, refreshCurrentCall, startCall, toggleCamera, toggleMicrophone, useCalling } from '../store/calling.ts';
import type { CallDto, CallKind, ChannelDto, MeetingDto, MeetingResponse, MeetingsResponse } from '../types.ts';
import { Avatar, Button, Dialog, Empty, Field, IconButton, MenuItem, Notice, Popover, Spinner, Tag, useMedia } from './ui.tsx';

const useMeetingUi = create<{ list: boolean; channelId: number | null; edit: MeetingDto | null; schedule: number | null; revision: number }>(() => ({ list: false, channelId: null, edit: null, schedule: null, revision: 0 }));
export function openMeetings(channelId: number | null = null): void { useMeetingUi.setState({ list: true, channelId, schedule: null, edit: null }); }
export function openScheduleMeeting(channelId: number, edit: MeetingDto | null = null): void { useMeetingUi.setState({ list: false, channelId, schedule: channelId, edit }); }
function closeMeetings(): void { useMeetingUi.setState({ list: false, schedule: null, edit: null }); }
function useClock(): number {
  const [now, setNow] = useState(Date.now);
  useEffect(() => { const timer = setInterval(() => setNow(Date.now()), 1000); return () => clearInterval(timer); }, []);
  return now;
}

export function CallActions({ channel }: { channel: ChannelDto }) {
  const me = useApp((s) => s.me);
  const users = useApp((s) => s.users);
  const online = useApp((s) => s.online);
  const connected = useApp((s) => s.conn === 'online');
  const state = useCalling();
  const compact = useMedia('(max-width: 639px)');
  const [anchor, setAnchor] = useState<HTMLElement | null>(null);
  if (channel.kind !== 'dm' || !me) return null;
  const peer = dmPeers(channel, users, me.id)[0];
  const reason = !connected ? 'Reconnect to TeamTalk to call' : !state.config ? 'Loading call settings' : !state.config.enabled ? 'Calling is disabled' : !peer?.isActive ? 'This account is not active' : !online[peer.id] ? 'This person is offline' : peer.availability === 'dnd' || peer.availability === 'in_meeting' ? 'This person is unavailable for calls' : isLiveCall(state.call) || state.preparing ? 'Finish or answer your current call first' : null;
  const begin = (kind: CallKind) => { setAnchor(null); void startCall(channel.id, kind); };
  const schedule = () => { setAnchor(null); openScheduleMeeting(channel.id); };
  if (compact) return <>
    <IconButton label="Calls and meetings" aria-haspopup="dialog" aria-expanded={Boolean(anchor)} onClick={(e) => setAnchor(anchor ? null : e.currentTarget)}><Phone size={18} /></IconButton>
    {anchor && <Popover anchor={anchor} label="Calls and meetings" onClose={() => setAnchor(null)} className="w-64 p-1">
      {reason && <p className="px-3 py-2 text-xs text-fg-mute">{reason}.</p>}
      <MenuItem icon={<Phone size={16} />} disabled={Boolean(reason)} onClick={() => begin('voice')}>Start voice call</MenuItem>
      <MenuItem icon={<Video size={16} />} disabled={Boolean(reason)} onClick={() => begin('video')}>Start video call</MenuItem>
      <MenuItem icon={<CalendarPlus size={16} />} disabled={!peer?.isActive} onClick={schedule}>Schedule a meeting</MenuItem>
      <MenuItem icon={<CalendarClock size={16} />} onClick={() => { setAnchor(null); openMeetings(channel.id); }}>View meetings</MenuItem>
    </Popover>}
  </>;
  return <div className="flex shrink-0 items-center gap-0.5" role="group" aria-label="Calls and meetings">
    <IconButton label="Start voice call" title={reason ?? 'Start voice call'} disabled={Boolean(reason)} onClick={() => begin('voice')}><Phone size={18} /></IconButton>
    <IconButton label="Start video call" title={reason ?? 'Start video call'} disabled={Boolean(reason)} onClick={() => begin('video')}><Video size={18} /></IconButton>
    <IconButton label="Schedule a meeting" disabled={!peer?.isActive} onClick={schedule}><CalendarPlus size={18} /></IconButton>
  </div>;
}

function MediaView({ stream, local = false, audioOnly = false, label }: { stream: MediaStream | null; local?: boolean; audioOnly?: boolean; label: string }) {
  const ref = useRef<HTMLVideoElement & HTMLAudioElement>(null);
  const [playNeeded, setPlayNeeded] = useState(false);
  useEffect(() => {
    const element = ref.current;
    if (!element) return;
    let current = true;
    element.srcObject = stream;
    setPlayNeeded(false);
    if (stream) void element.play().then(() => { if (current) setPlayNeeded(false); }).catch(() => { if (current && !local) setPlayNeeded(true); });
    return () => { current = false; element.srcObject = null; };
  }, [stream, local]);
  return <>
    {audioOnly ? <audio ref={ref} autoPlay aria-label={label} data-remote-audio="true" />
      : <video ref={ref} autoPlay playsInline muted={local} aria-label={label} data-call-video={local ? 'local' : 'remote'} className="aspect-video w-full rounded-xl bg-black object-contain" />}
    {playNeeded && <Button className="mt-2" onClick={() => { void ref.current?.play().then(() => setPlayNeeded(false)).catch(() => undefined); }}>Play call audio</Button>}
  </>;
}
function terminalLabel(call: CallDto): string {
  if (call.state === 'declined') return 'Call declined';
  if (call.state === 'missed') return 'No answer';
  if (call.state === 'failed') return 'Call could not connect';
  return 'Call ended';
}
function CallDock() {
  const state = useCalling();
  const me = useApp((s) => s.me);
  const users = useApp((s) => s.users);
  const now = useClock();
  const call = state.call;
  if (!me || (!call && !state.preparing && !state.error)) return null;
  const incoming = call?.calleeId === me.id && call.state === 'ringing';
  const assigned = call ? ownCallTab(call, me.id) : false;
  const otherWindow = Boolean(call && isLiveCall(call) && !incoming && !assigned);
  const peerId = call ? call.callerId === me.id ? call.calleeId : call.callerId : null;
  const peer = peerId === null ? undefined : users[peerId];
  const callLive = call && isLiveCall(call);
  const heading = state.preparing && !call ? 'Starting call' : incoming ? `Incoming ${call!.kind === 'voice' ? 'voice' : 'video'} call` : call && !callLive ? terminalLabel(call) : call?.kind === 'video' ? 'Video call' : 'Voice call';
  const status = otherWindow ? 'This call is in another window or sign-in.' : state.preparing ? 'Waiting for microphone/camera permission…' : incoming ? `${peer?.name ?? 'A teammate'} is calling.` : call?.state === 'ringing' ? `Ringing ${peer?.name ?? 'your teammate'}…` : call?.state === 'active' && state.mediaConnected ? 'Connected' : callLive ? 'Connecting media…' : call?.reason === 'server_restart' ? 'The server restarted. Start a new call when connected again.' : 'No media is being captured.';
  const elapsed = call?.startedAt && state.mediaConnected ? Math.max(0, Math.floor((now - Date.parse(call.startedAt)) / 1000)) : 0;
  const close = () => {
    if (incoming) void declineCall();
    else if (state.preparing || (callLive && assigned)) void finishCall();
    else dismissCallNotice();
  };
  // An active call in another window is a small notice, not a modal that cannot be dismissed.
  if (otherWindow) return <aside className="fixed bottom-4 right-4 z-40 max-w-xs rounded-xl border border-line bg-bg p-3 text-sm text-fg shadow-pop" aria-label="Call in another window"><p>A call is active in another window. Use that window to control it.</p></aside>;
  return <Dialog title={heading} onClose={close} top wide={call?.kind === 'video' && Boolean(state.local)}>
    <div data-call-state={call?.state ?? (state.preparing ? 'preparing' : 'idle')} data-media-connected={state.mediaConnected ? 'true' : 'false'}>
      <div className="mb-4 flex items-center gap-3"><Avatar user={peer} size={44} /><div className="min-w-0"><p className="truncate font-semibold">{peer?.name ?? 'TeamTalk call'}</p><p role="status" className="text-sm text-fg-soft">{status}</p></div></div>
      {state.error && <Notice tone="danger" className="mb-3"><p role="alert">{state.error}</p></Notice>}
      {callLive && state.config && !state.config.relayConfigured && <p className="mb-3 text-xs text-fg-mute">Direct calling is enabled. Some office/mobile networks require a TURN relay, which is not configured yet.</p>}
      {call?.kind === 'video' && state.local ? <div className="grid gap-3 sm:grid-cols-2">
        <div><MediaView stream={state.local} local label="Your camera preview" /><p className="mt-1 text-xs text-fg-mute">You{state.cameraOff || !state.local.getVideoTracks().length ? ' · camera off' : ''}</p></div>
        <div><MediaView stream={state.remote} label="Other participant video" /><p className="mt-1 text-xs text-fg-mute">{peer?.name ?? 'Other participant'}</p></div>
      </div> : state.remote ? <MediaView stream={state.remote} audioOnly label="Other participant audio" /> : null}
      {call?.state === 'active' && state.mediaConnected && <p role="timer" aria-live="off" className="mt-3 text-center text-sm tabular-nums">Call duration: {Math.floor(elapsed / 60)}:{String(elapsed % 60).padStart(2, '0')}</p>}
      <div className="mt-5 flex flex-wrap justify-center gap-2">
        {incoming ? <>
          <Button variant="danger" icon={<PhoneOff size={16} />} disabled={state.preparing} onClick={() => void declineCall()}>Decline</Button>
          <Button variant="primary" icon={call!.kind === 'video' ? <Video size={16} /> : <Phone size={16} />} disabled={state.preparing || !state.config?.enabled} busy={state.preparing} onClick={() => void acceptCall()}>Accept call</Button>
          {call!.kind === 'video' && <Button disabled={state.preparing || !state.config?.enabled} onClick={() => void acceptCall(true)}>Answer audio only</Button>}
        </> : callLive || state.preparing ? <>
          {state.local && <Button aria-pressed={state.muted} icon={state.muted ? <MicOff size={16} /> : <Mic size={16} />} onClick={toggleMicrophone}>{state.muted ? 'Unmute microphone' : 'Mute microphone'}</Button>}
          {call?.kind === 'video' && Boolean(state.local?.getVideoTracks().length) && <Button aria-pressed={state.cameraOff} icon={state.cameraOff ? <VideoOff size={16} /> : <Video size={16} />} onClick={toggleCamera}>{state.cameraOff ? 'Turn camera on' : 'Turn camera off'}</Button>}
          <Button variant="danger" icon={<PhoneOff size={16} />} onClick={() => void finishCall()}>{call?.state === 'ringing' || state.preparing ? 'Cancel call' : 'Hang up'}</Button>
        </> : <Button variant="primary" onClick={dismissCallNotice}>Close call notice</Button>}
      </div>
      <p className="mt-4 text-center text-xs text-fg-mute">1:1 browser call · no recording. Closing this panel ends or declines this call. Microphone/camera tracks stop on hang-up.</p>
    </div>
  </Dialog>;
}

function ScheduleMeeting({ channelId, edit }: { channelId: number; edit: MeetingDto | null }) {
  const users = useApp((s) => s.users);
  const meId = useApp((s) => s.me?.id ?? 0);
  const channel = useApp((s) => s.channels[channelId]);
  const peer = channel ? dmPeers(channel, users, meId)[0] : undefined;
  const [title, setTitle] = useState(edit?.title ?? 'Team catch-up');
  const [kind, setKind] = useState<CallKind>(edit?.kind ?? 'video');
  const [start, setStart] = useState(() => toLocalInput(edit ? new Date(edit.startsAt) : new Date(Math.ceil((Date.now() + 5 * 60_000) / 60_000) * 60_000)));
  const [duration, setDuration] = useState(edit ? Math.round((Date.parse(edit.endsAt) - Date.parse(edit.startsAt)) / 60_000) : 30);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (busy) return;
    const startsAt = new Date(start);
    if (!Number.isFinite(startsAt.getTime()) || toLocalInput(startsAt) !== start) { setError('Choose a valid local date/time. A daylight-saving gap cannot be scheduled.'); return; }
    if (title.trim().length < 2 || title.trim().length > 100 || !Number.isInteger(duration) || duration < 1 || duration > 240) { setError('Use a title of 2–100 characters and a duration of 1–240 minutes.'); return; }
    setBusy(true); setError(null);
    try {
      const body = { title: title.trim(), kind, startsAt: startsAt.toISOString(), endsAt: new Date(startsAt.getTime() + duration * 60_000).toISOString(), timeZone: zone };
      if (edit) await api.patch<MeetingResponse>(`/api/meetings/${edit.id}`, body);
      else await api.post<MeetingResponse>('/api/meetings', { channelId, ...body }, { patienceMs: 0 });
      openMeetings(channelId);
    } catch (err) { setError(errorMessage(err, 'The meeting could not be saved.')); }
    finally { setBusy(false); }
  };
  return <Dialog title={edit ? 'Edit meeting' : 'Schedule a meeting'} onClose={() => { if (!busy) closeMeetings(); }}>
    <p className="mb-4 text-sm text-fg-soft">A 1:1 {kind} meeting with <strong>{peer?.name ?? 'your teammate'}</strong>. Invitations appear in TeamTalk; no email invitation is sent.</p>
    {error && <Notice tone="danger" className="mb-3"><p role="alert">{error}</p></Notice>}
    <form onSubmit={(e) => void submit(e)} className="space-y-4">
      <Field label="Meeting title"><input className="field" value={title} maxLength={100} onChange={(e) => setTitle(e.target.value)} disabled={busy} /></Field>
      <Field label="Meeting type"><select className="field" value={kind} onChange={(e) => setKind(e.target.value as CallKind)} disabled={busy}><option value="video">Video meeting</option><option value="voice">Voice meeting</option></select></Field>
      <Field label="Meeting starts" hint={`Times are shown in ${zone}.`}><input type="datetime-local" className="field" value={start} onChange={(e) => setStart(e.target.value)} disabled={busy} required /></Field>
      <Field label="Duration (minutes)"><input type="number" className="field" min={1} max={240} value={duration} onChange={(e) => setDuration(Number(e.target.value))} disabled={busy} /></Field>
      <div className="flex justify-end gap-2"><Button disabled={busy} onClick={closeMeetings}>Cancel</Button><Button type="submit" variant="primary" busy={busy}>{edit ? 'Save meeting' : 'Schedule meeting'}</Button></div>
    </form>
  </Dialog>;
}
function MeetingsList({ channelId }: { channelId: number | null }) {
  const me = useApp((s) => s.me);
  const users = useApp((s) => s.users);
  const revision = useMeetingUi((s) => s.revision);
  const config = useCalling((s) => s.config);
  const conn = useApp((s) => s.conn);
  const [items, setItems] = useState<MeetingDto[]>([]);
  const [past, setPast] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const joinGeneration = useRef(0);
  useLayoutEffect(() => () => { joinGeneration.current += 1; }, [channelId]);
  const now = useClock();
  useEffect(() => {
    let current = true;
    setLoading(true);
    void api.get<MeetingsResponse>('/api/meetings', { channelId, includePast: past ? 'true' : 'false' })
      .then((r) => { if (current) { setItems(r.meetings); setError(null); } }, (err) => { if (current) setError(errorMessage(err, 'Meetings could not be loaded.')); })
      .finally(() => { if (current) setLoading(false); });
    return () => { current = false; };
  }, [channelId, past, revision]);
  const act = async (id: string, action: () => Promise<void>) => {
    if (busy) return;
    setBusy(id); setError(null);
    try { await action(); }
    catch (err) { setError(errorMessage(err, 'The meeting action could not be completed.')); }
    finally { setBusy(null); }
  };
  const join = async (meeting: MeetingDto) => {
    const generation = joinGeneration.current, token = useApp.getState().token;
    await refreshCurrentCall();
    const app = useApp.getState(), ui = useMeetingUi.getState();
    if (generation !== joinGeneration.current || !ui.list || ui.channelId !== channelId || app.phase !== 'ready' || app.token !== token || app.me?.id !== me?.id) return;
    const current = useCalling.getState().call;
    closeMeetings();
    if (current?.meetingId === meeting.id && current.state === 'ringing' && current.calleeId === me?.id) await acceptCall();
    else if (current?.meetingId === meeting.id && isLiveCall(current)) return;
    else await startCall(meeting.channelId, meeting.kind, meeting.id);
  };
  return <Dialog title="Meetings" onClose={closeMeetings} wide>
    <div className="mb-4 flex flex-wrap items-center justify-between gap-2"><p className="text-sm text-fg-soft">1:1 invitations · join from 15 minutes before the start until the scheduled end.</p><label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={past} onChange={(e) => setPast(e.target.checked)} />Show past and cancelled</label></div>
    {channelId !== null && <Button className="mb-4" icon={<CalendarPlus size={16} />} onClick={() => openScheduleMeeting(channelId)}>Schedule a meeting</Button>}
    {error && <Notice tone="danger" className="mb-3"><p role="alert">{error}</p></Notice>}
    {loading ? <p role="status" className="flex items-center gap-2 text-sm"><Spinner />Loading meetings…</p> : items.length === 0 ? <Empty title="No meetings here" icon={<CalendarClock size={24} />}><p>Open a direct conversation and use its calendar icon to schedule a meeting.</p></Empty> : <ul className="space-y-3" aria-label="Meeting invitations">
      {items.map((meeting) => {
        const peer = users[meeting.participantIds.find((id) => id !== me?.id) ?? 0];
        const canJoin = meeting.status === 'scheduled' && now >= Date.parse(meeting.startsAt) - 15 * 60_000 && now <= Date.parse(meeting.endsAt) && conn === 'online' && Boolean(config?.enabled);
        return <li key={meeting.id} className="rounded-xl border border-line p-4" data-meeting-id={meeting.id}>
          <div className="flex items-start justify-between gap-2"><h3 className="font-semibold">{meeting.title}</h3><Tag tone={meeting.status === 'cancelled' ? 'danger' : 'accent'}>{meeting.status === 'cancelled' ? 'Cancelled' : Date.parse(meeting.endsAt) < now ? 'Past' : 'Scheduled'}</Tag></div>
          <p className="mt-1 text-sm text-fg-soft">{meeting.kind === 'voice' ? 'Voice' : 'Video'} · {peer?.name ?? 'Teammate'} · {Math.round((Date.parse(meeting.endsAt) - Date.parse(meeting.startsAt)) / 60_000)} minutes</p>
          <p className="mt-1 text-sm">{formatFull(meeting.startsAt)} <span className="text-xs text-fg-mute">(your device time)</span></p>
          <div className="mt-3 flex flex-wrap gap-2">
            <Button variant="primary" disabled={!canJoin || busy !== null} onClick={() => void act(meeting.id, () => join(meeting))}>Join meeting</Button>
            <Button icon={<Download size={15} />} disabled={busy !== null} onClick={() => void act(meeting.id, async () => { const f = await api.download(`/api/meetings/${meeting.id}/calendar`); saveBlob(f.blob, f.filename); })}>Calendar file</Button>
            {meeting.organizerId === me?.id && meeting.status === 'scheduled' && Date.parse(meeting.endsAt) >= now && <>
              <Button disabled={busy !== null} onClick={() => openScheduleMeeting(meeting.channelId, meeting)}>Edit meeting</Button>
              <Button disabled={busy !== null} onClick={() => void act(meeting.id, async () => {
                const yes = await askConfirm({ title: 'Cancel this meeting?', body: 'The invitation stays in the history as cancelled. No message or file is deleted.', confirmLabel: 'Cancel meeting', danger: true });
                if (yes) { await api.post(`/api/meetings/${meeting.id}/cancel`); useMeetingUi.setState((s) => ({ revision: s.revision + 1 })); }
              })}>Cancel meeting</Button>
            </>}
          </div>
        </li>;
      })}
    </ul>}
    <p className="mt-4 text-xs text-fg-mute">Joining requests a real call; it does not switch on the other person's microphone or camera. Both participants must be online and available.</p>
  </Dialog>;
}

/** Global host remains mounted while browsing conversations, so invites and media are not lost. */
export function CollaborationHost() {
  const userId = useApp((s) => s.me?.id ?? 0);
  const token = useApp((s) => s.token);
  const phase = useApp((s) => s.phase);
  const ui = useMeetingUi();
  // Layout cleanup releases media during unmount, not in a later passive-effect turn.
  useLayoutEffect(() => {
    if (phase !== 'ready' || !userId || !token) return;
    return connectCalling(userId, token);
  }, [phase, userId, token]);
  useEffect(() => onCollaborationEvent((event) => {
    if (event.t === 'meeting.updated' || event.t === 'ready') useMeetingUi.setState((s) => ({ revision: s.revision + 1 }));
  }), []);
  useEffect(() => { if (phase !== 'ready') closeMeetings(); }, [phase]);
  useEffect(() => {
    if (phase !== 'ready') return;
    const url = new URL(window.location.href);
    if (/^[0-9a-f-]{36}$/i.test(url.searchParams.get('meeting') ?? '')) {
      const channel = Number(/^\/c\/(\d+)$/.exec(url.pathname)?.[1]);
      openMeetings(Number.isSafeInteger(channel) && channel > 0 ? channel : null);
    }
  }, [phase]);
  if (phase !== 'ready') return null;
  return <>
    {ui.schedule !== null ? <ScheduleMeeting key={ui.edit?.id ?? `new-${ui.schedule}`} channelId={ui.schedule} edit={ui.edit} /> : ui.list ? <MeetingsList channelId={ui.channelId} /> : null}
    <CallDock />
  </>;
}
