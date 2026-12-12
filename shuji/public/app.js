/* global io */
'use strict';

const $ = selector => document.querySelector(selector);
const $$ = selector => [...document.querySelectorAll(selector)];
const gamePath = new URL('.', location.href).pathname;
const PAGE_SIZE = 12;
const state = {
  mode: 'solo', user: null, room: null, activeRoom: null, selectedResultPlayer: null,
  selectedHistory: null, historyDetail: null, historyOffset: 0, historyRequest: 0,
  profileAvatar: '', timer: null, sending: false, leaving: false
};
let socket;
const elements = {
  home: $('#homeView'), game: $('#gameView'), lobby: $('#lobbyView'), play: $('#playView'),
  results: $('#resultsView'), startForm: $('#startForm'), startButton: $('#startButton'),
  code: $('#codeInput'), targets: $('#targetInput'), length: $('#lengthInput'),
  rounds: $('#roundInput'), targetValue: $('#targetValue'), lengthValue: $('#lengthValue'),
  roundValue: $('#roundValue'), roundPreview: $('#roundPreview'), elapsed: $('#elapsedTime'),
  roomLabel: $('#roomLabel'), roundNow: $('#roundNow'), roundLimit: $('#roundLimit'),
  solvedNow: $('#solvedNow'), targetCount: $('#targetCount'), lobbyPlayers: $('#lobbyPlayerList'),
  lobbyCount: $('#lobbyCount'), copyCode: $('#copyCode'), begin: $('#beginButton'),
  waiting: $('#waitingText'), boards: $('#boards'), status: $('#statusStrip'),
  guessForm: $('#guessForm'), guessInput: $('#guessInput'), guessLength: $('#guessLength'),
  resultTabs: $('#resultTabs'), resultBoards: $('#resultBoards'), answers: $('#answers'),
  dialog: $('#infoDialog'), dialogContent: $('#dialogContent'), toast: $('#toast'),
  historyDialog: $('#historyDialog'), historyStrategy: $('#historyStrategy'),
  historyBoards: $('#historyBoards'), historyAnswers: $('#historyAnswers'),
  profileDialog: $('#profileDialog'), avatarPicker: $('#avatarPicker'),
  avatarInput: $('#avatarInput'), profileName: $('#profileNameInput'), saveProfile: $('#saveProfileButton')
};
function setConnectionNotice(message) {
  $('#connectionNotice').textContent = message;
  $('#connectionNotice').classList.toggle('hidden', !message);
}

function showToast(message, error = false) {
  const target = document.querySelector('dialog[open]') || $('#game-shell');
  if (elements.toast.parentElement !== target) target.appendChild(elements.toast);
  elements.toast.textContent = message;
  elements.toast.className = `toast show${error ? ' error' : ''}`;
  clearTimeout(showToast.timer);
  showToast.timer = setTimeout(() => { elements.toast.className = 'toast'; }, 2900);
}

function applyProfile(user) {
  state.user = user;
  $('#profileName').textContent = user.name;
  $('#profileUsername').textContent = `@${user.username}`;
  fillAvatar($('#profileAvatar'), user);
}

function calculateRoundLimit(targetCount, length) {
  return Math.min(30, Math.max(4, targetCount + Math.ceil(Math.log2(length)) + 6));
}

function request(event, payload) {
  return new Promise((resolve, reject) => {
    if (!socket?.connected) {
      reject(new Error('连接正在恢复，请稍后再试'));
      return;
    }
    socket.timeout(8000).emit(event, payload, (timeoutError, response) => {
      if (timeoutError) {
        reject(new Error('连接超时，请稍后再试'));
        return;
      }
      if (response?.ok) resolve(response);
      else reject(new Error(response?.error || '网络连接失败'));
    });
  });
}

function initials(person) {
  return String(person?.name || '?').trim().slice(0, 1).toUpperCase();
}

function fillAvatar(container, person, fallback = '?') {
  container.replaceChildren();
  if (person?.avatar) {
    const image = document.createElement('img');
    image.src = person.avatar;
    image.alt = '';
    container.appendChild(image);
  } else {
    container.textContent = person ? initials(person) : fallback;
  }
}

function avatarNode(person, className = 'player-avatar') {
  const avatar = document.createElement('span');
  avatar.className = className;
  fillAvatar(avatar, person);
  return avatar;
}

function historyMode(record) {
  if (record.mode === 'solo') return '独自挑战';
  if (record.mode === 'pair') return '双人对战';
  return record.playerCount ? `${record.playerCount} 人竞赛` : '多人竞赛';
}

function formatHistoryTime(value) {
  return new Intl.DateTimeFormat('zh-CN', {
    month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit'
  }).format(new Date(value));
}

function historyCard(record) {
  const card = document.createElement('div');
  card.className = 'history-card';
  const open = document.createElement('button');
  open.type = 'button';
  open.className = 'history-open';
  const title = document.createElement('span');
  title.className = 'history-card-title';
  const mode = document.createElement('span');
  mode.className = `history-mode${record.mode === 'solo' ? '' : ' multi'}`;
  mode.textContent = historyMode(record);
  title.append(mode, formatHistoryTime(record.finishedAt));
  const result = document.createElement('strong');
  result.className = `history-card-result${record.won ? ' won' : ''}`;
  const solved = record.won ? '全部找到' : `找到 ${record.solvedCount}/${record.targetCount}`;
  result.textContent = [record.rank && record.mode !== 'solo' ? `第 ${record.rank} 名` : '',
    record.failed ? '中途退出' : '', solved, record.opponent ? `对手 ${record.opponent.name}` : ''
  ].filter(Boolean).join(' · ');
  const summary = document.createElement('small');
  summary.className = 'history-card-meta';
  summary.textContent = `${record.targetCount} 个目标 · ${record.length} 位数 · ${record.guessesUsed}/${record.roundLimit} 轮`;
  open.append(title, result, summary);
  open.addEventListener('click', () => openHistory(record));
  const remove = document.createElement('button');
  remove.className = 'history-delete';
  remove.type = 'button';
  remove.title = '删除这局历史';
  remove.setAttribute('aria-label', `删除 ${formatHistoryTime(record.finishedAt)} 的${mode.textContent}记录`);
  remove.textContent = '×';
  remove.addEventListener('click', async () => {
    if (!window.confirm('确认删除自己的这局记录？删除后无法恢复。')) return;
    try {
      await request('history:delete', { id: record.id });
      await refreshHistory();
      showToast('这局记录已删除');
    } catch (error) {
      showToast(error.message, true);
    }
  });
  card.append(open, remove);
  return card;
}

async function refreshHistory(offset = state.historyOffset) {
  const current = ++state.historyRequest;
  try {
    const { records, hasMore } = await request('history:list', { limit: PAGE_SIZE, offset });
    if (current !== state.historyRequest) return;
    if (offset && !records.length) return refreshHistory(Math.max(0, offset - PAGE_SIZE));
    state.historyOffset = offset;
    const list = $('#historyList');
    list.replaceChildren(...records.map(historyCard));
    list.scrollTop = 0;
    if (!records.length) {
      const empty = document.createElement('div');
      empty.className = 'history-empty';
      empty.innerHTML = '<span aria-hidden="true">↺</span><strong>还没有对局记录</strong><p>结束第一局后，就能在这里查看每轮猜测，重新挑战同一组数字。</p>';
      list.appendChild(empty);
    }
    $('#historyPages').classList.toggle('hidden', !hasMore && !offset);
    $('#historyPrevious').disabled = !offset;
    $('#historyNext').disabled = !hasMore;
    $('#historyPageNumber').textContent = String(offset / PAGE_SIZE + 1);
  } catch (error) {
    showToast(error.message, true);
  }
}

$('#historyNext').addEventListener('click', () => refreshHistory(state.historyOffset + PAGE_SIZE));
$('#historyPrevious').addEventListener('click', () => refreshHistory(Math.max(0, state.historyOffset - PAGE_SIZE)));

function openHistory(record) {
  state.selectedHistory = { id: record.id };
  state.historyDetail = null;
  $('#historyDialogTitle').textContent = `${historyMode(record)} · ${record.won ? '全部找到' : `找到 ${record.solvedCount}/${record.targetCount}`}`;
  $('#historyDialogMeta').textContent = `${formatHistoryTime(record.finishedAt)} · ${record.targetCount} 个目标 · ${record.length} 位数 · ${record.guessesUsed} 轮`;
  $('#historyRankings').replaceChildren();
  elements.historyStrategy.classList.add('hidden');
  elements.historyBoards.replaceChildren();
  elements.historyAnswers.replaceChildren();
  $('#viewStrategyButton').textContent = '查看这局策略';
  elements.historyDialog.showModal();
}

function renderHistoryRankings(record) {
  const rankings = $('#historyRankings');
  const players = record.participants || [];
  rankings.classList.toggle('hidden', players.length < 2);
  rankings.replaceChildren();
  if (players.length < 2) return;
  for (const player of players) {
    const row = document.createElement('li');
    const place = document.createElement('b');
    place.textContent = `#${player.rank}`;
    const score = document.createElement('span');
    score.textContent = `${player.failed ? '中途退出 · ' : ''}${player.solvedCount}/${record.targetCount} · ${player.guessesUsed} 轮`;
    row.append(place, player.name, score);
    rankings.appendChild(row);
  }
}

async function showSelectedStrategy() {
  try {
    if (!state.historyDetail) {
      const selected = state.selectedHistory;
      const { record } = await request('history:get', selected);
      if (state.selectedHistory !== selected) return;
      state.historyDetail = record;
    }
    const record = state.historyDetail;
    const visible = !elements.historyStrategy.classList.contains('hidden');
    if (visible) {
      elements.historyStrategy.classList.add('hidden');
      $('#viewStrategyButton').textContent = '查看这局策略';
      return;
    }
    renderHistoryRankings(record);
    const available = Math.min(window.innerWidth - 90, 840);
    const gaps = Math.max(0, record.targetCount - 1) * 12 + record.targetCount * Math.max(0, record.length - 1) * 2;
    const size = Math.max(17, Math.min(24, Math.floor((available - gaps) / (record.targetCount * record.length))));
    elements.historyBoards.style.setProperty('--tile-size', `${size}px`);
    renderBoards(elements.historyBoards, record.player, record);
    elements.historyAnswers.replaceChildren();
    record.secrets.forEach((answer, index) => {
      const span = document.createElement('span');
      span.className = 'answer';
      span.textContent = `${index + 1}. ${answer}`;
      elements.historyAnswers.appendChild(span);
    });
    elements.historyStrategy.classList.remove('hidden');
    $('#viewStrategyButton').textContent = '收起策略';
  } catch (error) {
    showToast(error.message, true);
  }
}

function openProfile() {
  const profile = state.user;
  if (!profile) return;
  state.profileAvatar = profile.avatar || '';
  elements.profileName.value = profile.name;
  elements.avatarInput.value = '';
  fillAvatar(elements.avatarPicker, profile);
  elements.profileDialog.showModal();
  setTimeout(() => elements.profileName.focus(), 0);
}

async function prepareAvatar(file) {
  if (!/^image\/(png|jpeg|gif|webp)$/.test(file.type)) throw new Error('仅支持 PNG、JPG、GIF 或 WebP 图片');
  if (file.size > 8 * 1024 * 1024) throw new Error('原图不能超过 8 MB');
  const source = URL.createObjectURL(file);
  try {
    const image = new Image();
    image.src = source;
    await image.decode();
    const canvas = document.createElement('canvas');
    const size = 320;
    canvas.width = size;
    canvas.height = size;
    const context = canvas.getContext('2d');
    context.fillStyle = '#f5f5f2';
    context.fillRect(0, 0, size, size);
    const scale = Math.max(size / image.naturalWidth, size / image.naturalHeight);
    const width = image.naturalWidth * scale;
    const height = image.naturalHeight * scale;
    context.drawImage(image, (size - width) / 2, (size - height) / 2, width, height);
    const avatar = canvas.toDataURL('image/jpeg', .86);
    if (avatar.length > 700 * 1024) throw new Error('处理后的头像仍然太大，请换一张图片');
    return avatar;
  } finally {
    URL.revokeObjectURL(source);
  }
}

function previewProfileAvatar() {
  fillAvatar(elements.avatarPicker, {
    name: elements.profileName.value || state.user?.name,
    avatar: state.profileAvatar
  });
}

function updatePreview() {
  elements.targetValue.textContent = elements.targets.value;
  elements.lengthValue.textContent = elements.length.value;
  const recommended = calculateRoundLimit(Number(elements.targets.value), Number(elements.length.value));
  elements.rounds.value = recommended;
  elements.roundValue.textContent = recommended;
  elements.roundPreview.textContent = recommended;
}

function setBoardSize(room) {
  const available = Math.min(window.innerWidth - 48, 1240);
  const boardGaps = Math.max(0, room.targetCount - 1) * 12;
  const cellGaps = room.targetCount * Math.max(0, room.length - 1) * 2;
  const maxSize = room.targetCount === 1 && room.roundLimit <= 10 ? 44 : 28;
  const size = Math.max(18, Math.min(maxSize,
    Math.floor((available - boardGaps - cellGaps) / (room.targetCount * room.length))));
  elements.boards.style.setProperty('--tile-size', `${size}px`);
  elements.resultBoards.style.setProperty('--tile-size', `${size}px`);
}

function createTileRow(value, feedback, length, locked = false) {
  const row = document.createElement('div');
  row.className = 'board-row';
  row.style.setProperty('--length', length);
  for (let index = 0; index < length; index += 1) {
    const tile = document.createElement('div');
    tile.className = `tile ${feedback?.[index] || (locked ? 'locked' : '')}`;
    tile.textContent = feedback ? value[index] : '';
    row.appendChild(tile);
  }
  return row;
}

function renderBoards(container, player, room) {
  container.replaceChildren();
  for (let targetIndex = 0; targetIndex < room.targetCount; targetIndex += 1) {
    const board = document.createElement('section');
    board.className = `board${player.solved[targetIndex] ? ' solved' : ''}`;
    const title = document.createElement('div');
    title.className = 'board-title';
    const solvedLabel = player.solved[targetIndex] ? `<b>第 ${player.solvedAt[targetIndex]} 轮找到</b>` : '';
    title.innerHTML = `<span>轨迹 ${String(targetIndex + 1).padStart(2, '0')}</span>${solvedLabel}`;
    const grid = document.createElement('div');
    grid.className = 'board-grid';
    let solvedBefore = false;

    for (let round = 0; round < room.roundLimit; round += 1) {
      const guess = player.guesses?.[round];
      const feedback = guess?.feedback?.[targetIndex];
      if (feedback) {
        grid.appendChild(createTileRow(guess.value, feedback, room.length));
        if (feedback.every((item) => item === 'correct')) solvedBefore = true;
      } else {
        grid.appendChild(createTileRow('', null, room.length, solvedBefore));
      }
    }
    board.append(title, grid);
    container.appendChild(board);
  }
}

function renderLobby(room) {
  elements.lobby.classList.remove('hidden');
  elements.play.classList.add('hidden');
  elements.results.classList.add('hidden');
  elements.copyCode.textContent = room.code;
  $('#lobbySettings').textContent = `${room.targetCount} 个目标 · 每个 ${room.length} 位 · 最多 ${room.roundLimit} 轮`;
  elements.lobbyCount.textContent = `${room.players.filter(player => player.connected).length} / 30`;
  elements.lobbyPlayers.replaceChildren();
  room.players.forEach((player) => {
    const pill = document.createElement('span');
    pill.className = `player-pill${player.id === room.hostId ? ' host' : ''}${player.connected ? '' : ' offline'}`;
    pill.append(avatarNode(player), player.name, player.id === room.viewerId ? '（我）' : '', player.connected ? '' : ' · 重连中');
    elements.lobbyPlayers.appendChild(pill);
  });
  const isHost = room.viewerId === room.hostId;
  const offline = room.players.some(player => !player.connected);
  elements.begin.classList.toggle('hidden', !isHost);
  elements.begin.disabled = room.players.length < 2 || offline;
  elements.begin.querySelector('span').textContent = room.players.length < 2
    ? '等待其他玩家加入' : offline ? '等待玩家重新连接' : `开始 ${room.players.length} 人对局`;
  elements.waiting.classList.toggle('hidden', isHost);
}

function renderStatus(room) {
  elements.status.replaceChildren();
  room.players.forEach((player, index) => {
    const chip = document.createElement('div');
    chip.className = `rank-chip${player.id === room.viewerId ? ' me' : ''}${player.failed ? ' failed' : ''}`;
    const progress = player.failed ? '已退出' : !player.connected && !player.finishedAt ? '重连中' : `${player.solvedCount}/${room.targetCount} · ${player.guessesUsed}轮`;
    const rank = document.createElement('b');
    rank.textContent = `#${index + 1}`;
    chip.append(avatarNode(player), rank, document.createTextNode(`${player.name} · ${progress}`));
    elements.status.appendChild(chip);
  });
}

function renderPlay(room, previous) {
  elements.lobby.classList.add('hidden');
  elements.play.classList.remove('hidden');
  elements.results.classList.add('hidden');
  elements.roundNow.textContent = room.viewer.guessesUsed;
  elements.solvedNow.textContent = room.viewer.solvedCount;
  renderStatus(room);
  // Other players' moves only change the rankings. Keep the local board and scroll position intact.
  if (previous?.code !== room.code || previous.status !== 'playing' ||
      previous.viewer.guessesUsed !== room.viewer.guessesUsed) {
    renderBoards(elements.boards, room.viewer, room);
  }
  const disabled = Boolean(room.viewer.finishedAt);
  elements.guessInput.disabled = disabled;
  elements.guessForm.querySelector('button').disabled = disabled;
  elements.guessForm.classList.toggle('hidden', disabled);
  $('#finishNotice').classList.toggle('hidden', !disabled);
  if (disabled) {
    const remaining = room.players.filter(player => !player.finishedAt).length;
    $('#finishNotice').textContent = `已完成作答，等待其余 ${remaining} 人结束。赛后可在对局记录中复盘。`;
  }
}

function renderResults(room) {
  elements.lobby.classList.add('hidden');
  elements.play.classList.add('hidden');
  elements.results.classList.remove('hidden');
  const own = room.players.find((player) => player.id === room.viewerId) || room.players[0];
  const won = own?.solvedCount === room.targetCount;
  $('#resultTitle').textContent = own?.failed ? '已退出，本局失败' : won ? '全部轨迹已找到' : '追迹告一段落';
  $('#resultCopy').textContent = room.mode === 'multi'
    ? `你排名第 ${room.players.findIndex(player => player.id === room.viewerId) + 1}。选择玩家，查看每个人的推理轨迹。`
    : `${own?.guessesUsed || 0} 轮猜测，${own?.solvedCount || 0} 个目标被成功锁定。`;

  elements.resultTabs.replaceChildren();
  room.players.forEach((player, index) => {
    const button = document.createElement('button');
    const selectedId = state.selectedResultPlayer || own.id;
    button.className = `result-tab${selectedId === player.id ? ' active' : ''}`;
    button.append(
      avatarNode(player),
      document.createTextNode(`#${index + 1} ${player.name} · ${player.failed ? '失败' : `${player.solvedCount}/${room.targetCount}`}`)
    );
    button.addEventListener('click', () => {
      state.selectedResultPlayer = player.id;
      renderResults(room);
    });
    elements.resultTabs.appendChild(button);
  });

  const selected = room.players.find((player) => player.id === (state.selectedResultPlayer || own.id)) || own;
  renderBoards(elements.resultBoards, selected, room);
  elements.answers.replaceChildren();
  (room.secrets || []).forEach((answer, index) => {
    const span = document.createElement('span');
    span.className = 'answer';
    span.textContent = `${index + 1}. ${answer}`;
    elements.answers.appendChild(span);
  });
}

function formatElapsed(milliseconds) {
  const total = Math.max(0, Math.floor(milliseconds / 1000));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = total % 60;
  return hours
    ? `${String(hours).padStart(2, '0')}:${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`
    : `${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`;
}

function syncGameTimer(room) {
  clearInterval(state.timer);
  state.timer = null;
  if (!room.startedAt) {
    elements.elapsed.textContent = '00:00';
    return;
  }
  const update = () => {
    const end = room.viewer.finishedAt || room.finishedAt || Date.now();
    elements.elapsed.textContent = formatElapsed(end - room.startedAt);
  };
  update();
  if (room.status === 'playing') state.timer = setInterval(update, 1000);
}

function rememberRoom(room) {
  // The account cookie authenticates the player. Only the room code is needed to reconnect.
  if (room?.status === 'lobby' || room?.status === 'playing') {
    sessionStorage.setItem('shuji:active', JSON.stringify({ account: state.user.id, code: room.code }));
  } else {
    sessionStorage.removeItem('shuji:active');
  }
}

function renderResume(activeRoom) {
  state.activeRoom = activeRoom;
  $('#resumePanel').classList.toggle('hidden', !activeRoom);
  if (activeRoom) {
    $('#resumeLabel').textContent = activeRoom.mode === 'solo'
      ? '你还有一局未结束的独自挑战。'
      : `你已在房间 ${activeRoom.code}，可切换到这台设备继续。`;
  }
}

async function resumeRoom(activeRoom) {
  if (!activeRoom) return;
  $('#resumeButton').disabled = true;
  try {
    applyRoom((await request('room:resume', { code: activeRoom.code })).room);
  } catch (error) {
    showToast(error.message, true);
    if (socket.connected) {
      try {
        const response = await request('account:get', {});
        if (!response.activeRoom) showHome();
        renderResume(response.activeRoom);
      } catch (refreshError) {
        showToast(refreshError.message, true);
      }
    }
  } finally {
    $('#resumeButton').disabled = false;
  }
}

function showHome() {
  clearInterval(state.timer);
  rememberRoom(null);
  state.room = null;
  state.selectedResultPlayer = null;
  elements.guessInput.value = '';
  elements.game.classList.add('hidden');
  elements.home.classList.remove('hidden');
  renderResume(null);
  refreshHistory(0);
}

function applyRoom(room) {
  if (state.leaving) return;
  if (state.room?.code !== room.code) {
    state.selectedResultPlayer = null;
    elements.guessInput.value = '';
  }
  const previous = state.room;
  const focus = room.status === 'playing' && (state.room?.status !== 'playing' || state.room?.code !== room.code);
  state.room = room;
  renderResume(null);
  rememberRoom(room);
  elements.home.classList.add('hidden');
  elements.game.classList.remove('hidden');
  syncGameTimer(room);
  setBoardSize(room);
  elements.roomLabel.textContent = room.mode === 'solo' ? '独自挑战' : `房间 ${room.code}`;
  elements.roundLimit.textContent = room.roundLimit;
  elements.targetCount.textContent = room.targetCount;
  elements.roundNow.textContent = room.viewer.guessesUsed;
  elements.solvedNow.textContent = room.viewer.solvedCount;
  elements.guessLength.textContent = room.length;
  elements.guessInput.maxLength = room.length;
  elements.guessInput.placeholder = '0'.repeat(room.length);
  $('.game-meta').classList.toggle('hidden', room.status === 'lobby');
  $('#gameTitle').textContent = room.status === 'lobby' ? '等待开局' : room.status === 'finished' ? '对局结果' : '追踪全部数字';
  $('#backButton').textContent = room.status === 'finished' ? '返回大厅' : room.status === 'lobby' ? '离开房间' : '退出对局';
  if (room.status === 'lobby') renderLobby(room);
  else if (room.status === 'playing') renderPlay(room, previous);
  else renderResults(room);
  if (focus && !room.viewer.finishedAt) elements.guessInput.focus({ preventScroll: true });
}

function selectMode(mode) {
  state.mode = mode;
  $$('.mode-tab').forEach((item) => {
    item.classList.toggle('active', item.dataset.mode === mode);
    item.setAttribute('aria-pressed', String(item.dataset.mode === mode));
  });
  $$('.join-only').forEach((item) => item.classList.toggle('hidden', mode !== 'join'));
  $$('.config-only').forEach((item) => item.classList.toggle('hidden', mode === 'join'));
  elements.code.disabled = mode !== 'join';
  elements.code.required = mode === 'join';
  elements.startButton.querySelector('span').textContent =
    mode === 'join' ? '进入房间' : mode === 'create' ? '创建房间' : '开始追迹';
  $('#modeHint').textContent = {
    solo: '独自练习，结束后可以复盘每轮猜测。',
    create: '创建后分享房间号或链接，2–30 人可以一起竞速。',
    join: '输入朋友分享的 6 位房间号，等待房主开始。'
  }[mode];
}

$$('.mode-tab').forEach(button => button.addEventListener('click', () => {
  selectMode(button.dataset.mode);
  if (state.mode === 'join') elements.code.focus();
}));

elements.code.addEventListener('input', () => {
  elements.code.value = elements.code.value.toUpperCase().replace(/[^A-Z0-9]/g, '');
});
[elements.targets, elements.length].forEach(input => input.addEventListener('input', updatePreview));
elements.rounds.addEventListener('input', () => {
  elements.roundValue.textContent = elements.rounds.value;
});
$('#resumeButton').addEventListener('click', () => resumeRoom(state.activeRoom));

elements.startForm.addEventListener('submit', async event => {
  event.preventDefault();
  if (elements.startButton.disabled) return;
  elements.startButton.disabled = true;
  try {
    const payload = {
      targetCount: Number(elements.targets.value),
      length: Number(elements.length.value),
      roundLimit: Number(elements.rounds.value),
      code: elements.code.value.trim().toUpperCase()
    };
    const eventName = { solo: 'game:solo', create: 'room:create', join: 'room:join' }[state.mode];
    applyRoom((await request(eventName, payload)).room);
    if (new URL(location.href).searchParams.has('room')) history.replaceState(null, '', gamePath);
  } catch (error) {
    showToast(error.message, true);
    if (socket.connected) {
      try { renderResume((await request('account:get', {})).activeRoom); } catch {}
    }
  } finally {
    elements.startButton.disabled = false;
  }
});

elements.begin.addEventListener('click', async () => {
  elements.begin.disabled = true;
  try {
    await request('room:start', { code: state.room.code, token: state.room.viewer.token });
  } catch (error) {
    showToast(error.message, true);
    if (state.room?.status === 'lobby') renderLobby(state.room);
  }
});

async function copyText(text) {
  if (navigator.clipboard && window.isSecureContext) {
    try {
      await navigator.clipboard.writeText(text);
      return;
    } catch {
      // Fall back for browsers that expose the API but deny clipboard permission.
    }
  }

  const textarea = document.createElement('textarea');
  textarea.value = text;
  textarea.setAttribute('readonly', '');
  textarea.style.position = 'fixed';
  textarea.style.opacity = '0';
  document.body.appendChild(textarea);
  textarea.select();
  textarea.setSelectionRange(0, text.length);
  const copied = document.execCommand('copy');
  textarea.remove();
  if (!copied) throw new Error('浏览器拒绝了剪贴板访问');
}

elements.copyCode.addEventListener('click', async () => {
  try {
    await copyText(state.room.code);
    showToast(`房间号 ${state.room.code} 已复制`);
  } catch (error) {
    showToast(`${error.message}，请长按房间号手动复制`, true);
  }
});

$('#copyRoomLink').addEventListener('click', async () => {
  const link = new URL(gamePath, location.origin);
  link.searchParams.set('room', state.room.code);
  try {
    await copyText(link.href);
    showToast('房间链接已复制，可以发给朋友了');
  } catch {
    window.prompt('复制下方房间链接', link.href);
  }
});

elements.guessInput.addEventListener('input', () => {
  elements.guessInput.value = elements.guessInput.value.replace(/\D/g, '').slice(0, state.room?.length || 10);
});

elements.guessForm.addEventListener('submit', async (event) => {
  event.preventDefault();
  if (state.sending || state.room?.status !== 'playing' || state.room.viewer.finishedAt) return;
  state.sending = true;
  const guess = elements.guessInput.value;
  if (guess.length !== state.room.length) {
    state.sending = false;
    showToast(`请输入 ${state.room.length} 位数字`, true);
    return;
  }
  const button = elements.guessForm.querySelector('button');
  button.disabled = true;
  try {
    await request('game:guess', { code: state.room.code, token: state.room.viewer.token, guess });
    elements.guessInput.value = '';
  } catch (error) {
    showToast(error.message, true);
  } finally {
    state.sending = false;
    button.disabled = Boolean(state.room?.viewer?.finishedAt);
  }
});

window.shujiHasLiveGame = () => state.room?.status === 'playing' && !state.room.viewer.finishedAt;

async function leaveAndGo(destination = null) {
  if (state.leaving) return;
  if (window.shujiHasLiveGame() && !window.confirm('退出后，这局会记为中途退出。确认离开？')) return;
  state.leaving = true;
  try {
    if (state.room && state.room.status !== 'finished') {
      await request('room:leave', { code: state.room.code, token: state.room.viewer.token, abandon: true });
    }
    if (destination) {
      rememberRoom(null);
      location.assign(destination);
    } else {
      showHome();
    }
  } catch (error) {
    showToast(error.message, true);
    if (socket.connected) {
      try {
        const { activeRoom } = await request('account:get', {});
        if (!activeRoom) showHome();
      } catch {}
    }
  } finally {
    state.leaving = false;
  }
}

$('#homeButton').addEventListener('click', () => leaveAndGo());
$('#backButton').addEventListener('click', () => leaveAndGo());
$('#functionHome').addEventListener('click', event => {
  if (!state.room) return;
  event.preventDefault();
  leaveAndGo(event.currentTarget.href);
});
$('#game-shell .brand').addEventListener('click', event => {
  if (!state.room) return;
  event.preventDefault();
  leaveAndGo();
});

$('#profileButton').addEventListener('click', openProfile);

elements.avatarPicker.addEventListener('click', () => elements.avatarInput.click());
elements.avatarInput.addEventListener('change', async () => {
  const file = elements.avatarInput.files[0];
  if (!file) return;
  elements.avatarPicker.disabled = true;
  try {
    state.profileAvatar = await prepareAvatar(file);
    previewProfileAvatar();
  } catch (error) {
    showToast(error.message, true);
  } finally {
    elements.avatarPicker.disabled = false;
    elements.avatarInput.value = '';
  }
});
elements.profileName.addEventListener('input', () => {
  if (!state.profileAvatar) previewProfileAvatar();
});
$('#removeAvatarButton').addEventListener('click', () => {
  state.profileAvatar = '';
  previewProfileAvatar();
});
elements.saveProfile.addEventListener('click', async () => {
  elements.saveProfile.disabled = true;
  try {
    const response = await request('account:profile', {
      name: elements.profileName.value,
      avatar: state.profileAvatar
    });
    applyProfile(response.user);
    elements.profileDialog.close();
    showToast('个人资料已保存');
  } catch (error) {
    showToast(error.message, true);
  } finally {
    elements.saveProfile.disabled = false;
  }
});
$$('[data-profile-close]').forEach((button) => button.addEventListener('click', () => elements.profileDialog.close()));
elements.profileDialog.addEventListener('click', (event) => {
  if (event.target === elements.profileDialog) elements.profileDialog.close();
});

$('#viewStrategyButton').addEventListener('click', showSelectedStrategy);
$('#replayHistoryButton').addEventListener('click', async () => {
  const button = $('#replayHistoryButton');
  button.disabled = true;
  try {
    const response = await request('history:replay', state.selectedHistory);
    elements.historyDialog.close();
    applyRoom(response.room);
  } catch (error) {
    showToast(error.message, true);
  } finally {
    button.disabled = false;
  }
});
$$('[data-history-close]').forEach((button) => button.addEventListener('click', () => elements.historyDialog.close()));
elements.historyDialog.addEventListener('click', (event) => {
  if (event.target === elements.historyDialog) elements.historyDialog.close();
});

$('#helpButton').addEventListener('click', () => {
  elements.dialogContent.innerHTML = `
    <h2>如何留下数迹</h2>
    <p>系统会生成 N 个互不相同、可含前导零的 M 位数字。每轮输入一个 M 位数字，它会同时作用于所有尚未找到的目标。</p>
    <div class="legend"><span class="green">绿色 · 数字与位置都正确</span><span class="orange">橙色 · 数字存在但位置错误</span><span class="gray">灰色 · 不存在或数量已用尽</span></div>
    <p>重复数字严格按出现次数判定。猜中一个目标后，该列整行变绿，之后不再显示提示。找到全部目标即可获胜。</p>
    <p><b>创建房间</b>后，分享房间号或链接给已有账号的朋友。2–30 人可一起竞速。所有人猜同一组数字，比赛中只显示进度和排名。</p>
    <p>所有人结束后可查看完整棋盘。每个账号独立保存自己的对局，包含中途退出的记录。断线后 60 秒内可以继续。</p>`;
  elements.dialog.showModal();
});

$$('[data-close]').forEach((button) => button.addEventListener('click', () => elements.dialog.close()));
elements.dialog.addEventListener('click', (event) => {
  if (event.target === elements.dialog) elements.dialog.close();
});

function applyTheme(theme) {
  document.documentElement.dataset.theme = theme;
  const light = theme === 'light';
  $('#themeButton').textContent = light ? '☾ 深色' : '☀ 浅色';
  $('#themeButton').setAttribute('aria-label', light ? '切换深色模式' : '切换浅色模式');
  document.querySelector('meta[name="theme-color"]').content = light ? '#f5f8fb' : '#0a0f1b';
}

$('#themeButton').addEventListener('click', () => {
  const next = document.documentElement.dataset.theme === 'light' ? 'dark' : 'light';
  localStorage.setItem('shuji:theme', next);
  applyTheme(next);
});

window.addEventListener('resize', () => {
  if (state.room) setBoardSize(state.room);
});

function readSavedRoom() {
  try {
    const saved = JSON.parse(sessionStorage.getItem('shuji:active'));
    return saved?.account === state.user.id ? saved.code : null;
  } catch {
    return null;
  }
}

async function syncAccount() {
  try {
    const { user, activeRoom } = await request('account:get', {});
    if (state.user.id !== user.id) {
      location.reload();
      return;
    }
    applyProfile(user);
    setConnectionNotice('');
    if (activeRoom && activeRoom.code === readSavedRoom()) {
      await resumeRoom(activeRoom);
    } else {
      if (state.room && state.room.status !== 'finished') {
        showHome();
        showToast('上一局已结束或已在其他设备继续。');
      }
      renderResume(activeRoom);
    }
    await refreshHistory();
  } catch (error) {
    if (socket.connected) {
      setConnectionNotice(`${error.message}，正在重试…`);
      setTimeout(() => { if (socket.connected) syncAccount(); }, 3000);
    }
  }
}

applyTheme(localStorage.getItem('shuji:theme') || 'light');
updatePreview();
window.shujiAccount.ready.then(({ user }) => {
  applyProfile(user);
  localStorage.removeItem('shuji:pair-token');
  sessionStorage.removeItem('shuji:lobby');
  const code = new URL(location.href).searchParams.get('room')?.trim().toUpperCase();
  if (code && /^[A-Z0-9]{6}$/.test(code)) {
    elements.code.value = code;
    selectMode('join');
  } else {
    selectMode('solo');
  }
  socket = io({ path: `${gamePath}socket.io`, autoConnect: false });
  socket.on('connect', syncAccount);
  socket.on('connect_error', error => {
    if (error.data?.code === 'AUTH_REQUIRED') return window.shujiAccount.expired();
    setConnectionNotice('连接暂时中断，正在重试…');
  });
  socket.on('disconnect', () => {
    if (!state.leaving) setConnectionNotice(window.shujiHasLiveGame()
      ? '正在重新连接，60 秒内恢复连接可继续对局。' : '连接中断，正在重新连接…');
  });
  socket.on('account:expired', () => window.shujiAccount.expired());
  socket.on('history:update', () => {
    if (!state.room) refreshHistory();
  });
  socket.on('room:update', room => {
    if (state.room?.code === room.code) applyRoom(room);
  });
  socket.on('room:replaced', async ({ code }) => {
    if (state.room?.code !== code) return;
    showHome();
    try {
      const { activeRoom } = await request('account:get', {});
      renderResume(activeRoom);
      showToast(activeRoom ? '对局已切换到其他设备。' : '房间已过期。');
    } catch (error) {
      showToast(error.message, true);
    }
  });
  socket.connect();
});
