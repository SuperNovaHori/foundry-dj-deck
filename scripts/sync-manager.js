import { MODULE_ID, PLAYBACK_MODES, SOCKET_NAME, VOLUME_MODES } from "./constants.js";

/**
 * Clamp and round a volume value to [0, 1] with 3 decimal places.
 * @param {number} v
 * @returns {number}
 */
function clampVolume(v) {
  const n = Number(v);
  if (!Number.isFinite(n)) return 0.5;
  return Math.round(Math.min(1, Math.max(0, n)) * 1000) / 1000;
}

/**
 * Manages AmbientSound groups, linked playlists, relative/uniform/disabled master volume,
 * and synchronized seeking across clients.
 */
export class AmbientSoundGroupManager {
  constructor() {
    this._advanceLock = new Set();
    this._autoAdvanceTimer = null;
    this._internalVolumeUpdates = new Set();
    this._syncWrapped = false;
  }

  /**
   * Initialize socket listener, PointSoundSource#sync override, and GM auto-advance watcher.
   */
  init() {
    game.socket.on(SOCKET_NAME, (payload) => this._onSocketMessage(payload));
    this._installPointSoundSourceSyncPatch();

    if (game.user.isGM) {
      this._startAutoAdvanceWatcher();
    }
  }

  /**
   * Wrap Foundry V14's PointSoundSource#sync so grouped AmbientSounds always start/resume
   * at the DJ Deck's live offset instead of Foundry's native (context.currentTime % duration).
   */
  _installPointSoundSourceSyncPatch() {
    if (this._syncWrapped) return;
    const PointSoundSource = foundry?.canvas?.sources?.PointSoundSource;
    if (!PointSoundSource?.prototype?.sync) return;

    const manager = this;
    const origSync = PointSoundSource.prototype.sync;

    PointSoundSource.prototype.sync = async function (isAudible, volume, options = {}) {
      const doc = this.object?.document;
      const groupName = (doc?.getFlag(MODULE_ID, "group") ?? "").trim();

      if (!groupName || !isAudible) {
        return origSync.call(this, isAudible, volume, options);
      }

      const wasPlaying = Boolean(this.sound?.playing);
      const result = await origSync.call(this, isAudible, volume, options);

      if (!wasPlaying && this.sound?.playing) {
        const state = manager.getGroupState(groupName, doc.parent);
        if (state.startedAt || state.pausedAt > 0) {
          const targetOffset = manager.getGroupCurrentTime(groupName);
          const loop = state.mode === PLAYBACK_MODES.LOOP;
          const dur = Number(this.sound.duration) || 0;
          const clamped =
            dur > 0
              ? loop
                ? targetOffset % dur
                : Math.min(targetOffset, Math.max(0, dur - 0.1))
              : Math.max(0, targetOffset);

          if (Math.abs((Number(this.sound.currentTime) || 0) - clamped) > 0.35) {
            await this.sound.stop({ fade: 0 });
            await this.sound.play({
              volume,
              offset: clamped,
              fade: 0,
              loop
            });
          }
        }
      }

      return result;
    };

    this._syncWrapped = true;
  }

  /**
   * Return all AmbientSoundDocuments on the active scene belonging to a group.
   * @param {string} groupName
   * @param {Scene} [scene=canvas.scene]
   * @returns {AmbientSoundDocument[]}
   */
  getGroupDocuments(groupName, scene = canvas?.scene) {
    if (!scene || !groupName) return [];
    return scene.sounds.filter(
      (doc) => (doc.getFlag(MODULE_ID, "group") ?? "").trim() === groupName
    );
  }

  /**
   * Return all AmbientSound placeables on the canvas belonging to a group.
   * @param {string} groupName
   * @returns {AmbientSound[]}
   */
  getGroupPlaceables(groupName) {
    if (!canvas?.sounds?.placeables || !groupName) return [];
    return canvas.sounds.placeables.filter(
      (p) => (p.document.getFlag(MODULE_ID, "group") ?? "").trim() === groupName
    );
  }

  /**
   * Return sorted unique group names present on the given scene (including empty groups).
   * @param {Scene} [scene=canvas.scene]
   * @returns {string[]}
   */
  getSceneGroupNames(scene = canvas?.scene) {
    if (!scene) return [];
    const names = new Set();

    const savedGroups = scene.getFlag(MODULE_ID, "groups") ?? {};
    for (const key of Object.keys(savedGroups)) {
      const trimmed = key.trim();
      if (trimmed) names.add(trimmed);
    }

    for (const doc of scene.sounds) {
      const g = (doc.getFlag(MODULE_ID, "group") ?? "").trim();
      if (g) names.add(g);
    }

    return Array.from(names).sort((a, b) => a.localeCompare(b));
  }

  /**
   * Create a new empty group in the current scene.
   * @param {string} rawName
   * @param {Scene} [scene=canvas.scene]
   * @returns {Promise<string|null>}
   */
  async createGroup(rawName, scene = canvas?.scene) {
    if (!scene || !game.user.isGM) return null;
    const name = String(rawName ?? "").trim();
    if (!name) return null;

    const currentAll = foundry.utils.deepClone(scene.getFlag(MODULE_ID, "groups") ?? {});
    if (!currentAll[name]) {
      currentAll[name] = {
        playlistId: "",
        soundId: "",
        trackPath: "",
        playing: false,
        locked: false,
        mode: PLAYBACK_MODES.SEQUENTIAL,
        volumeMode: VOLUME_MODES.RELATIVE,
        volume: 1,
        startedAt: null,
        pausedAt: 0
      };
      await scene.setFlag(MODULE_ID, "groups", currentAll);
    }
    return name;
  }

  /**
   * Delete a group and unlink all its AmbientSounds (without deleting them from the map).
   * @param {string} groupName
   * @param {Scene} [scene=canvas.scene]
   */
  async deleteGroup(groupName, scene = canvas?.scene) {
    if (!scene || !game.user.isGM || !groupName) return;

    const docs = this.getGroupDocuments(groupName, scene);
    if (docs.length) {
      const updates = docs.map((d) => ({
        _id: d.id,
        [`flags.${MODULE_ID}.-=group`]: null,
        [`flags.${MODULE_ID}.-=baseVolume`]: null
      }));
      await scene.updateEmbeddedDocuments("AmbientSound", updates);
    }

    const currentAll = foundry.utils.deepClone(scene.getFlag(MODULE_ID, "groups") ?? {});
    if (groupName in currentAll) {
      delete currentAll[groupName];
      await scene.unsetFlag(MODULE_ID, "groups");
      if (Object.keys(currentAll).length > 0) {
        await scene.setFlag(MODULE_ID, "groups", currentAll);
      }
    }
  }

  /**
   * Add one or more AmbientSound IDs to a group and immediately sync them to the group's state.
   * Captures each sound's current volume as its baseVolume for Relative Master Volume mode.
   * @param {string} groupName
   * @param {string[]} soundIds
   * @param {Scene} [scene=canvas.scene]
   * @returns {Promise<number>}
   */
  async addSoundsToGroup(groupName, soundIds, scene = canvas?.scene) {
    if (!scene || !game.user.isGM || !groupName) return 0;
    const uniqueIds = Array.from(new Set(soundIds)).filter((id) => scene.sounds.has(id));
    if (!uniqueIds.length) return 0;

    await this.createGroup(groupName, scene);
    const state = this.getGroupState(groupName, scene);
    const lockStatus = this.getGroupLockStatus(groupName, scene);
    const shouldInheritLock = lockStatus.total > 0 ? lockStatus.allLocked : Boolean(state.locked);
    const hasConfiguredAudio = Boolean(state.trackPath);

    const updates = uniqueIds.map((id) => {
      const doc = scene.sounds.get(id);
      const currentVol = clampVolume(doc?.volume ?? 0.5);
      const existingBase = doc?.getFlag(MODULE_ID, "baseVolume");
      const baseVol = Number.isFinite(existingBase) ? clampVolume(existingBase) : currentVol;

      const patch = {
        _id: id,
        [`flags.${MODULE_ID}.group`]: groupName,
        [`flags.${MODULE_ID}.baseVolume`]: baseVol
      };

      if (hasConfiguredAudio) {
        patch.path = state.trackPath;
        patch.repeat = state.mode === PLAYBACK_MODES.LOOP;
        patch.hidden = !state.playing;
      }

      if (shouldInheritLock) {
        patch.locked = true;
      }

      if (state.volumeMode === VOLUME_MODES.RELATIVE) {
        patch.volume = clampVolume(baseVol * state.volume);
      } else if (state.volumeMode === VOLUME_MODES.UNIFORM) {
        patch.volume = clampVolume(state.volume);
      }
      // In DISABLED mode, do not modify doc.volume at all

      return patch;
    });

    await this._runInternalVolumeUpdate(uniqueIds, async () => {
      await scene.updateEmbeddedDocuments("AmbientSound", updates);
    });

    if (hasConfiguredAudio && state.playing) {
      const offset = this.getGroupCurrentTime(groupName);
      this._broadcastSync(groupName, {
        offset,
        trackPath: state.trackPath,
        loop: state.mode === PLAYBACK_MODES.LOOP
      });
    }

    return uniqueIds.length;
  }

  /**
   * Unlink a single AmbientSound from its group (keeps the AmbientSound on the map).
   * @param {string} soundId
   * @param {Scene} [scene=canvas.scene]
   */
  async removeSoundFromGroup(soundId, scene = canvas?.scene) {
    if (!scene || !game.user.isGM || !soundId) return;
    const doc = scene.sounds.get(soundId);
    if (!doc) return;
    await scene.updateEmbeddedDocuments("AmbientSound", [
      {
        _id: doc.id,
        [`flags.${MODULE_ID}.-=group`]: null,
        [`flags.${MODULE_ID}.-=baseVolume`]: null
      }
    ]);
  }

  /**
   * Read persisted group state from scene flags with safe defaults.
   * @param {string} groupName
   * @param {Scene} [scene=canvas.scene]
   */
  getGroupState(groupName, scene = canvas?.scene) {
    const allGroups = scene?.getFlag(MODULE_ID, "groups") ?? {};
    const saved = allGroups[groupName] ?? {};
    const docs = this.getGroupDocuments(groupName, scene);
    const firstDoc = docs[0];

    const volumeMode = Object.values(VOLUME_MODES).includes(saved.volumeMode)
      ? saved.volumeMode
      : VOLUME_MODES.RELATIVE;

    return {
      playlistId: saved.playlistId ?? "",
      soundId: saved.soundId ?? "",
      trackPath: saved.trackPath ?? firstDoc?.path ?? "",
      playing: saved.playing ?? (docs.length > 0 && docs.some((d) => !d.hidden && Boolean(d.path))),
      locked: saved.locked ?? (docs.length > 0 && docs.every((d) => Boolean(d.locked))),
      mode: saved.mode ?? PLAYBACK_MODES.SEQUENTIAL,
      volumeMode,
      volume: Number.isFinite(saved.volume) ? clampVolume(saved.volume) : 1,
      startedAt: saved.startedAt ?? null,
      pausedAt: Number.isFinite(saved.pausedAt) ? saved.pausedAt : 0
    };
  }

  /**
   * Save partial state for a group onto the scene flags.
   * @param {string} groupName
   * @param {object} patch
   * @param {Scene} [scene=canvas.scene]
   */
  async setGroupState(groupName, patch, scene = canvas?.scene) {
    if (!scene || !game.user.isGM) return;
    const currentAll = foundry.utils.deepClone(scene.getFlag(MODULE_ID, "groups") ?? {});
    const prev = this.getGroupState(groupName, scene);
    currentAll[groupName] = { ...prev, ...patch };
    await scene.setFlag(MODULE_ID, "groups", currentAll);
  }

  /**
   * Get the best known duration (in seconds) for the active track in a group.
   * @param {string} groupName
   * @returns {number}
   */
  getGroupDuration(groupName) {
    const placeables = this.getGroupPlaceables(groupName);
    for (const p of placeables) {
      const dur = Number(p.sound?.duration);
      if (Number.isFinite(dur) && dur > 0) return dur;
    }
    const state = this.getGroupState(groupName);
    if (state.playlistId && state.soundId) {
      const pl = game.playlists.get(state.playlistId);
      const ps = pl?.sounds.get(state.soundId);
      const dur = Number(ps?.sound?.duration);
      if (Number.isFinite(dur) && dur > 0) return dur;
    }
    return 0;
  }

  /**
   * Compute current playback position (in seconds) for a group.
   * @param {string} groupName
   * @returns {number}
   */
  getGroupCurrentTime(groupName) {
    const state = this.getGroupState(groupName);
    const duration = this.getGroupDuration(groupName);

    if (!state.playing) {
      return Math.max(0, state.pausedAt || 0);
    }

    if (state.startedAt) {
      const elapsed = Math.max(0, (Date.now() - state.startedAt) / 1000);
      if (duration > 0) {
        return state.mode === PLAYBACK_MODES.LOOP
          ? elapsed % duration
          : Math.min(elapsed, duration);
      }
      return elapsed;
    }

    const placeables = this.getGroupPlaceables(groupName);
    for (const p of placeables) {
      const ct = Number(p.sound?.currentTime);
      if (Number.isFinite(ct) && ct >= 0) return ct;
    }
    return 0;
  }

  /**
   * Link a Foundry Playlist (including Soundscape Adventure playlists) to a group.
   * @param {string} groupName
   * @param {string} playlistId
   */
  async setGroupPlaylist(groupName, playlistId) {
    if (!game.user.isGM || !canvas?.scene) return;
    const pl = playlistId ? game.playlists.get(playlistId) : null;
    const firstSound = pl?.sounds?.contents?.[0] ?? null;

    await this.setGroupState(groupName, {
      playlistId: pl?.id ?? "",
      soundId: firstSound?.id ?? "",
      trackPath: firstSound?.path ?? this.getGroupState(groupName).trackPath,
      pausedAt: 0,
      startedAt: null
    });

    if (firstSound?.path) {
      const state = this.getGroupState(groupName);
      if (state.playing) {
        await this.playTrack(groupName, firstSound.id, { offset: 0 });
      } else {
        await this._updateGroupDocuments(groupName, {
          path: firstSound.path,
          repeat: state.mode === PLAYBACK_MODES.LOOP
        });
      }
    }
  }

  /**
   * Play a specific PlaylistSound across all AmbientSounds in a group.
   * @param {string} groupName
   * @param {string} soundId
   * @param {{ offset?: number }} [options]
   */
  async playTrack(groupName, soundId, { offset = 0 } = {}) {
    if (!game.user.isGM || !canvas?.scene) return;
    const state = this.getGroupState(groupName);
    const pl = state.playlistId ? game.playlists.get(state.playlistId) : null;
    const ps = pl?.sounds.get(soundId) ?? null;

    const trackPath = ps?.path ?? state.trackPath;
    if (!trackPath) {
      ui.notifications.warn(`Grupo "${groupName}" não possui faixa de áudio selecionada.`);
      return;
    }

    const clampedOffset = Math.max(0, Number(offset) || 0);
    const startedAt = Date.now() - clampedOffset * 1000;
    const loop = state.mode === PLAYBACK_MODES.LOOP;

    await this.setGroupState(groupName, {
      soundId: ps?.id ?? state.soundId,
      trackPath,
      playing: true,
      startedAt,
      pausedAt: clampedOffset
    });

    await this._updateGroupDocuments(
      groupName,
      {
        path: trackPath,
        hidden: false,
        repeat: loop
      },
      { applyVolume: true }
    );

    this._broadcastSync(groupName, {
      offset: clampedOffset,
      trackPath,
      loop
    });
  }

  /**
   * Toggle play/pause for a group.
   * @param {string} groupName
   */
  async togglePlay(groupName) {
    if (!game.user.isGM || !canvas?.scene) return;
    const state = this.getGroupState(groupName);

    if (state.playing) {
      await this.pauseGroup(groupName);
    } else {
      await this.resumeGroup(groupName);
    }
  }

  /**
   * Pause all AmbientSounds in a group and remember exact timestamp.
   * @param {string} groupName
   */
  async pauseGroup(groupName) {
    if (!game.user.isGM || !canvas?.scene) return;
    const pausedAt = this.getGroupCurrentTime(groupName);

    await this.setGroupState(groupName, {
      playing: false,
      pausedAt,
      startedAt: null
    });

    await this._updateGroupDocuments(groupName, { hidden: true });
  }

  /**
   * Resume all AmbientSounds in a group from saved pausedAt offset.
   * @param {string} groupName
   */
  async resumeGroup(groupName) {
    if (!game.user.isGM || !canvas?.scene) return;
    const state = this.getGroupState(groupName);

    let soundId = state.soundId;
    let trackPath = state.trackPath;

    if (!trackPath && state.playlistId) {
      const pl = game.playlists.get(state.playlistId);
      const first = pl?.sounds?.contents?.[0];
      if (first) {
        soundId = first.id;
        trackPath = first.path;
      }
    }

    if (!trackPath) {
      ui.notifications.warn(`Grupo "${groupName}" não tem música configurada.`);
      return;
    }

    const offset = Math.max(0, state.pausedAt || 0);
    const startedAt = Date.now() - offset * 1000;
    const loop = state.mode === PLAYBACK_MODES.LOOP;

    await this.setGroupState(groupName, {
      soundId,
      trackPath,
      playing: true,
      startedAt,
      pausedAt: offset
    });

    await this._updateGroupDocuments(
      groupName,
      {
        path: trackPath,
        hidden: false,
        repeat: loop
      },
      { applyVolume: true }
    );

    this._broadcastSync(groupName, { offset, trackPath, loop });
  }

  /**
   * Seek all AmbientSounds in a group to a specific timestamp (seconds).
   * @param {string} groupName
   * @param {number} offset
   */
  async seekGroup(groupName, offset) {
    if (!game.user.isGM || !canvas?.scene) return;
    const state = this.getGroupState(groupName);
    const clampedOffset = Math.max(0, Number(offset) || 0);
    const loop = state.mode === PLAYBACK_MODES.LOOP;
    const placeables = this.getGroupPlaceables(groupName);
    const anyLivePlaying = placeables.some((p) => Boolean(p.sound?.playing));

    if (state.playing || anyLivePlaying) {
      await this.setGroupState(groupName, {
        playing: true,
        startedAt: Date.now() - clampedOffset * 1000,
        pausedAt: clampedOffset
      });
      this._broadcastSync(groupName, {
        offset: clampedOffset,
        trackPath: state.trackPath,
        loop
      });
    } else {
      await this.setGroupState(groupName, {
        pausedAt: clampedOffset,
        startedAt: null
      });
    }
  }

  /**
   * Play next or previous track in the group's linked playlist.
   * @param {string} groupName
   * @param {1 | -1} direction
   */
  async stepTrack(groupName, direction = 1) {
    if (!game.user.isGM || !canvas?.scene) return;
    const state = this.getGroupState(groupName);
    const pl = state.playlistId ? game.playlists.get(state.playlistId) : null;
    const sounds = pl?.sounds?.contents ?? [];
    if (!sounds.length) return;

    let nextSound;
    if (state.mode === PLAYBACK_MODES.SHUFFLE && sounds.length > 1) {
      const candidates = sounds.filter((s) => s.id !== state.soundId);
      nextSound = candidates[Math.floor(Math.random() * candidates.length)];
    } else {
      const idx = sounds.findIndex((s) => s.id === state.soundId);
      const nextIdx =
        idx === -1
          ? 0
          : (idx + direction + sounds.length) % sounds.length;
      nextSound = sounds[nextIdx];
    }

    if (nextSound) {
      await this.playTrack(groupName, nextSound.id, { offset: 0 });
    }
  }

  /**
   * Cycle playback mode: sequential -> loop -> shuffle -> sequential.
   * @param {string} groupName
   */
  async cycleMode(groupName) {
    if (!game.user.isGM || !canvas?.scene) return;
    const state = this.getGroupState(groupName);
    const order = [
      PLAYBACK_MODES.SEQUENTIAL,
      PLAYBACK_MODES.LOOP,
      PLAYBACK_MODES.SHUFFLE
    ];
    const nextMode = order[(order.indexOf(state.mode) + 1) % order.length];
    const loop = nextMode === PLAYBACK_MODES.LOOP;

    await this.setGroupState(groupName, { mode: nextMode });
    await this._updateGroupDocuments(groupName, { repeat: loop });
  }

  /**
   * Cycle volume mode: relative -> uniform -> disabled -> relative.
   * @param {string} groupName
   */
  async cycleVolumeMode(groupName) {
    if (!game.user.isGM || !canvas?.scene) return;
    const state = this.getGroupState(groupName);
    const order = [
      VOLUME_MODES.RELATIVE,
      VOLUME_MODES.UNIFORM,
      VOLUME_MODES.DISABLED
    ];
    const nextMode = order[(order.indexOf(state.volumeMode) + 1) % order.length];

    // If entering RELATIVE mode, ensure every sound has a baseVolume snapshot
    if (nextMode === VOLUME_MODES.RELATIVE) {
      const docs = this.getGroupDocuments(groupName);
      const baseUpdates = [];
      for (const doc of docs) {
        const existingBase = doc.getFlag(MODULE_ID, "baseVolume");
        if (!Number.isFinite(existingBase)) {
          baseUpdates.push({
            _id: doc.id,
            [`flags.${MODULE_ID}.baseVolume`]: clampVolume(doc.volume)
          });
        }
      }
      if (baseUpdates.length) {
        await this._runInternalVolumeUpdate(
          baseUpdates.map((u) => u._id),
          async () => {
            await canvas.scene.updateEmbeddedDocuments("AmbientSound", baseUpdates);
          }
        );
      }
    }

    await this.setGroupState(groupName, { volumeMode: nextMode });

    if (nextMode !== VOLUME_MODES.DISABLED) {
      await this._applyGroupVolume(groupName, state.volume, nextMode);
    }
  }

  /**
   * Set master volume for a group according to its volumeMode.
   * @param {string} groupName
   * @param {number} volume
   */
  async setGroupVolume(groupName, volume) {
    if (!game.user.isGM || !canvas?.scene) return;
    const state = this.getGroupState(groupName);
    if (state.volumeMode === VOLUME_MODES.DISABLED) return;

    const masterVol = clampVolume(volume);
    await this.setGroupState(groupName, { volume: masterVol });
    await this._applyGroupVolume(groupName, masterVol, state.volumeMode);
  }

  /**
   * When the GM manually edits an individual AmbientSound's volume in its config sheet,
   * automatically recalculate its baseVolume so Relative Master Volume stays proportional.
   * @param {AmbientSoundDocument} doc
   * @param {object} changes
   */
  async handleManualAmbientSoundUpdate(doc, changes) {
    if (!game.user.isGM || !canvas?.scene) return;
    if (doc.parent?.id !== canvas.scene.id) return;
    if (this._internalVolumeUpdates.has(doc.id)) return;

    const groupName = (doc.getFlag(MODULE_ID, "group") ?? "").trim();
    if (!groupName) return;

    const state = this.getGroupState(groupName, doc.parent);

    // If the sound was just assigned to a group via AmbientSoundConfig, inherit group lock if fully locked
    const groupChanged = Boolean(changes?.flags?.[MODULE_ID] && "group" in changes.flags[MODULE_ID]);
    const volumeChanged = "volume" in changes;

    if (groupChanged && !("locked" in changes)) {
      const otherDocs = this.getGroupDocuments(groupName, doc.parent).filter((d) => d.id !== doc.id);
      const groupIsLocked =
        otherDocs.length > 0 ? otherDocs.every((d) => Boolean(d.locked)) : Boolean(state.locked);
      if (groupIsLocked && !doc.locked) {
        await this._runInternalVolumeUpdate([doc.id], async () => {
          await doc.update({ locked: true });
        });
      }
    }

    if (!volumeChanged && !groupChanged) return;

    if (state.volumeMode === VOLUME_MODES.RELATIVE) {
      const currentVol = clampVolume(doc.volume);
      const newBase =
        state.volume > 0 ? clampVolume(currentVol / state.volume) : currentVol;

      await this._runInternalVolumeUpdate([doc.id], async () => {
        await doc.setFlag(MODULE_ID, "baseVolume", newBase);
      });
    } else if (groupChanged && !Number.isFinite(doc.getFlag(MODULE_ID, "baseVolume"))) {
      await this._runInternalVolumeUpdate([doc.id], async () => {
        await doc.setFlag(MODULE_ID, "baseVolume", clampVolume(doc.volume));
      });
    }
  }

  /**
   * Compute live lock status across all AmbientSounds in a group.
   * @param {string} groupName
   * @param {Scene} [scene=canvas.scene]
   */
  getGroupLockStatus(groupName, scene = canvas?.scene) {
    const docs = this.getGroupDocuments(groupName, scene);
    const total = docs.length;
    if (total === 0) {
      const savedLocked = Boolean(this.getGroupState(groupName, scene).locked);
      return {
        total: 0,
        lockedCount: 0,
        allLocked: savedLocked,
        anyLocked: savedLocked,
        mixed: false
      };
    }

    const lockedCount = docs.filter((d) => Boolean(d.locked)).length;
    const allLocked = lockedCount === total;
    const anyLocked = lockedCount > 0;
    return {
      total,
      lockedCount,
      allLocked,
      anyLocked,
      mixed: anyLocked && !allLocked
    };
  }

  /**
   * Toggle lock state for all AmbientSounds in a group.
   * If ANY sound in the group is locked (including mixed state), unlocks all; otherwise locks all.
   * @param {string} groupName
   */
  async toggleLockGroup(groupName) {
    if (!game.user.isGM || !canvas?.scene || !groupName) return;
    const status = this.getGroupLockStatus(groupName);
    const targetLocked = !status.anyLocked;

    await this.setGroupState(groupName, { locked: targetLocked });
    await this._updateGroupDocuments(groupName, { locked: targetLocked });
  }

  /**
   * Toggle hidden state on all AmbientSounds in a group.
   * @param {string} groupName
   */
  async toggleMuteGroup(groupName) {
    if (!game.user.isGM || !canvas?.scene) return;
    const docs = this.getGroupDocuments(groupName);
    const allHidden = docs.length > 0 && docs.every((d) => d.hidden);
    if (allHidden) {
      await this.resumeGroup(groupName);
    } else {
      await this.pauseGroup(groupName);
    }
  }

  /**
   * Visually ping all AmbientSound sources in a group on the canvas.
   * @param {string} groupName
   */
  pingGroup(groupName) {
    const docs = this.getGroupDocuments(groupName);
    if (!docs.length || !canvas?.ping) return;
    for (const doc of docs) {
      canvas.ping({ x: doc.x, y: doc.y }, { style: "pulse" });
    }
    if (docs[0]) {
      canvas.animatePan({ x: docs[0].x, y: docs[0].y, duration: 400 });
    }
  }

  /**
   * Pan and ping a single AmbientSound on the canvas.
   * @param {string} soundId
   */
  focusSound(soundId) {
    const doc = canvas?.scene?.sounds.get(soundId);
    if (!doc) return;
    canvas.animatePan({ x: doc.x, y: doc.y, duration: 350 });
    canvas.ping?.({ x: doc.x, y: doc.y }, { style: "pulse" });
  }

  /**
   * Sync a newly loaded canvas (e.g., player join/reload or scene change) to live group offsets.
   */
  async syncAllGroupsOnCanvasReady() {
    if (!canvas?.scene) return;
    const groupNames = this.getSceneGroupNames(canvas.scene);
    for (const groupName of groupNames) {
      const state = this.getGroupState(groupName);
      if (!state.playing || !state.startedAt) continue;
      const offset = this.getGroupCurrentTime(groupName);
      await this._applyLocalSeek(canvas.scene.id, groupName, offset, {
        trackPath: state.trackPath,
        loop: state.mode === PLAYBACK_MODES.LOOP
      });
    }
  }

  /**
   * Mirror a PlaylistSound play/pause action from the native Playlists sidebar or Soundscape Adventure.
   * @param {PlaylistSound} playlistSound
   * @param {object} changes
   */
  async handlePlaylistSoundUpdate(playlistSound, changes) {
    if (!game.user.isGM || !canvas?.scene) return;
    if (!game.settings.get(MODULE_ID, "mirrorPlaylists")) return;
    if (!("playing" in changes)) return;

    const playlist = playlistSound.parent;
    if (!playlist) return;

    const matchingGroups = this.getSceneGroupNames(canvas.scene).filter(
      (g) => this.getGroupState(g).playlistId === playlist.id
    );
    if (!matchingGroups.length) return;

    if (changes.playing === true) {
      if (playlistSound.volume > 0) {
        await playlistSound.update({ volume: 0 });
      }
      for (const groupName of matchingGroups) {
        await this.playTrack(groupName, playlistSound.id, { offset: 0 });
      }
    } else if (changes.playing === false) {
      const stillPlaying = playlist.sounds.some((s) => s.playing);
      if (!stillPlaying) {
        for (const groupName of matchingGroups) {
          const state = this.getGroupState(groupName);
          if (state.playing && state.soundId === playlistSound.id) {
            await this.pauseGroup(groupName);
          }
        }
      }
    }
  }

  /**
   * Compute and apply effective volumes to all AmbientSounds in a group.
   * @param {string} groupName
   * @param {number} masterVol
   * @param {string} volumeMode
   */
  async _applyGroupVolume(groupName, masterVol, volumeMode) {
    const scene = canvas?.scene;
    if (!scene || volumeMode === VOLUME_MODES.DISABLED) return;
    const docs = this.getGroupDocuments(groupName, scene);
    if (!docs.length) return;

    const updates = docs.map((d) => {
      if (volumeMode === VOLUME_MODES.RELATIVE) {
        const storedBase = d.getFlag(MODULE_ID, "baseVolume");
        const baseVol = Number.isFinite(storedBase)
          ? clampVolume(storedBase)
          : clampVolume(d.volume);
        const patch = {
          _id: d.id,
          volume: clampVolume(baseVol * masterVol)
        };
        if (!Number.isFinite(storedBase)) {
          patch[`flags.${MODULE_ID}.baseVolume`] = baseVol;
        }
        return patch;
      }
      // UNIFORM
      return {
        _id: d.id,
        volume: clampVolume(masterVol)
      };
    });

    await this._runInternalVolumeUpdate(
      updates.map((u) => u._id),
      async () => {
        await scene.updateEmbeddedDocuments("AmbientSound", updates);
      }
    );
  }

  /**
   * Batch-update all AmbientSound documents in a group (optionally applying volume according to volumeMode).
   * @param {string} groupName
   * @param {object} updateData
   * @param {{ applyVolume?: boolean }} [options]
   */
  async _updateGroupDocuments(groupName, updateData, { applyVolume = false } = {}) {
    const scene = canvas?.scene;
    if (!scene) return;
    const docs = this.getGroupDocuments(groupName, scene);
    if (!docs.length) return;

    const state = this.getGroupState(groupName, scene);

    const updates = docs.map((d) => {
      const patch = { _id: d.id, ...updateData };
      if (applyVolume && state.volumeMode !== VOLUME_MODES.DISABLED) {
        if (state.volumeMode === VOLUME_MODES.RELATIVE) {
          const storedBase = d.getFlag(MODULE_ID, "baseVolume");
          const baseVol = Number.isFinite(storedBase)
            ? clampVolume(storedBase)
            : clampVolume(d.volume);
          patch.volume = clampVolume(baseVol * state.volume);
          if (!Number.isFinite(storedBase)) {
            patch[`flags.${MODULE_ID}.baseVolume`] = baseVol;
          }
        } else {
          patch.volume = clampVolume(state.volume);
        }
      }
      return patch;
    });

    await this._runInternalVolumeUpdate(
      updates.map((u) => u._id),
      async () => {
        await scene.updateEmbeddedDocuments("AmbientSound", updates);
      }
    );
  }

  /**
   * Guard internal volume updates so handleManualAmbientSoundUpdate does not overwrite baseVolume.
   * @param {string[]} ids
   * @param {() => Promise<void>} fn
   */
  async _runInternalVolumeUpdate(ids, fn) {
    for (const id of ids) this._internalVolumeUpdates.add(id);
    try {
      await fn();
    } finally {
      setTimeout(() => {
        for (const id of ids) this._internalVolumeUpdates.delete(id);
      }, 150);
    }
  }

  /**
   * Broadcast a seek/sync command to all clients and execute locally.
   */
  _broadcastSync(groupName, { offset, trackPath, loop }) {
    const sceneId = canvas?.scene?.id;
    if (!sceneId) return;

    const payload = {
      type: "syncSeek",
      sceneId,
      groupName,
      offset,
      trackPath,
      loop
    };

    game.socket.emit(SOCKET_NAME, payload);
    this._applyLocalSeek(sceneId, groupName, offset, { trackPath, loop });
  }

  /**
   * Handle incoming socket events.
   */
  _onSocketMessage(payload) {
    if (!payload || payload.type !== "syncSeek") return;
    this._applyLocalSeek(payload.sceneId, payload.groupName, payload.offset, {
      trackPath: payload.trackPath,
      loop: payload.loop
    });
  }

  /**
   * Apply seek offset to all AmbientSound placeables in a group on this client.
   */
  async _applyLocalSeek(sceneId, groupName, offset, { trackPath = null, loop = false } = {}) {
    if (canvas?.scene?.id !== sceneId) return;
    const placeables = this.getGroupPlaceables(groupName);
    if (!placeables.length) return;

    const safeDecode = (str) => {
      try {
        return decodeURIComponent(str);
      } catch {
        return str;
      }
    };
    const normalizedTarget = trackPath ? safeDecode(trackPath) : null;

    let needsPerceptionRefresh = false;

    await Promise.all(
      placeables.map(async (ambient) => {
        if (ambient.document.hidden) return;

        let sound = ambient.sound;
        for (let i = 0; i < 18; i++) {
          sound = ambient.sound;
          if (sound) {
            if (!normalizedTarget || !sound.src) break;
            if (safeDecode(sound.src).endsWith(normalizedTarget)) break;
          }
          await new Promise((r) => setTimeout(r, 80));
        }
        if (!sound) return;

        try {
          if (!sound.loaded) await sound.load();
          const duration = Number(sound.duration) || 0;
          let targetOffset = Math.max(0, Number(offset) || 0);
          if (duration > 0) {
            targetOffset = loop
              ? targetOffset % duration
              : Math.min(targetOffset, Math.max(0, duration - 0.1));
          }

          const wasPlaying = Boolean(sound.playing);
          const currentVol = Number.isFinite(sound.volume)
            ? sound.volume
            : ambient.document.volume;

          // Clear Foundry's saved pausedTime so AmbientSound#sync cannot snap back to an old timestamp
          if ("pausedTime" in sound) {
            sound.pausedTime = null;
          }

          // Fast path for streamed HTMLAudioElement (long music tracks): seek directly in-place
          const mediaEl = sound.element ?? sound.container?.element ?? null;
          if (mediaEl && typeof mediaEl.currentTime === "number") {
            if (wasPlaying) {
              mediaEl.currentTime = targetOffset;
              return;
            }
            if (ambient.isAudible !== false) {
              needsPerceptionRefresh = true;
              await sound.play({
                offset: targetOffset,
                loop,
                volume: currentVol,
                fade: 0
              });
              if (Math.abs(mediaEl.currentTime - targetOffset) > 1.5) {
                mediaEl.currentTime = targetOffset;
              }
            }
            return;
          }

          // Buffer-based AudioBufferSourceNode path (Foundry V14 default for webm/ogg/mp3 buffers):
          // Must stop with fade:0 before restarting at the exact targetOffset.
          if (wasPlaying) {
            await sound.stop({ fade: 0 });
            if ("pausedTime" in sound) {
              sound.pausedTime = null;
            }
          }

          if (wasPlaying || ambient.isAudible !== false) {
            await sound.play({
              offset: targetOffset,
              loop,
              volume: currentVol,
              fade: 0
            });
          }
        } catch (err) {
          console.warn(`[${MODULE_ID}] Failed to sync AmbientSound ${ambient.id}:`, err);
        }
      })
    );

    if (needsPerceptionRefresh) {
      try {
        canvas.perception?.update({ refreshSounds: true });
      } catch {
        // Ignore if canvas perception is unavailable
      }
    }
  }

  /**
   * Periodically checks if a playing sequential/shuffle track has ended and advances to the next track.
   */
  _startAutoAdvanceWatcher() {
    if (this._autoAdvanceTimer) clearInterval(this._autoAdvanceTimer);
    this._autoAdvanceTimer = setInterval(async () => {
      if (!canvas?.scene || !game.user.isGM) return;

      for (const groupName of this.getSceneGroupNames(canvas.scene)) {
        if (this._advanceLock.has(groupName)) continue;

        const state = this.getGroupState(groupName);
        if (!state.playing || state.mode === PLAYBACK_MODES.LOOP || !state.playlistId) continue;

        const duration = this.getGroupDuration(groupName);
        if (duration <= 0) continue;

        const elapsed = state.startedAt ? (Date.now() - state.startedAt) / 1000 : 0;
        if (elapsed >= duration - 0.35) {
          this._advanceLock.add(groupName);
          try {
            await this.stepTrack(groupName, 1);
          } finally {
            setTimeout(() => this._advanceLock.delete(groupName), 1500);
          }
        }
      }
    }, 500);
  }
}
