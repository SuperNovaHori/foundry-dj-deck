import { MODE_META, MODULE_ID, VOLUME_MODES, VOLUME_MODE_META, formatTime } from "./constants.js";
import { extractDroppedSoundId, getSelectedAmbientSoundIds } from "./sidebar-grouping.js";

const { ApplicationV2, HandlebarsApplicationMixin, DialogV2 } = foundry.applications.api;

/**
 * Floating DJ Deck / Ambient Sound Groups control panel (Foundry V14 ApplicationV2).
 */
export class AmbientSoundGroupsApp extends HandlebarsApplicationMixin(ApplicationV2) {
  static DEFAULT_OPTIONS = {
    id: "asg-dj-deck",
    tag: "div",
    window: {
      title: "Ambient Sound Groups — DJ Deck",
      icon: "fa-solid fa-sliders",
      resizable: true
    },
    position: {
      width: 455,
      height: "auto"
    },
    actions: {
      createGroup: AmbientSoundGroupsApp._onCreateGroup,
      refreshDeck: AmbientSoundGroupsApp._onRefreshDeck,
      toggleMembers: AmbientSoundGroupsApp._onToggleMembers,
      addSelected: AmbientSoundGroupsApp._onAddSelected,
      focusMember: AmbientSoundGroupsApp._onFocusMember,
      removeMember: AmbientSoundGroupsApp._onRemoveMember,
      pingGroup: AmbientSoundGroupsApp._onPingGroup,
      toggleLockGroup: AmbientSoundGroupsApp._onToggleLockGroup,
      toggleMuteGroup: AmbientSoundGroupsApp._onToggleMuteGroup,
      deleteGroup: AmbientSoundGroupsApp._onDeleteGroup,
      prevTrack: AmbientSoundGroupsApp._onPrevTrack,
      togglePlay: AmbientSoundGroupsApp._onTogglePlay,
      nextTrack: AmbientSoundGroupsApp._onNextTrack,
      cycleMode: AmbientSoundGroupsApp._onCycleMode,
      cycleVolumeMode: AmbientSoundGroupsApp._onCycleVolumeMode
    }
  };

  static PARTS = {
    main: {
      template: `modules/${MODULE_ID}/templates/dj-deck.hbs`
    }
  };

  constructor(manager, options = {}) {
    super(options);
    this.manager = manager;
    this._ticker = null;
    this._draggingGroups = new Set();
    this._expandedGroups = new Set();
  }

  /** @override */
  async _prepareContext() {
    const scene = canvas?.scene;
    const playlists = game.playlists.contents
      .map((pl) => ({
        id: pl.id,
        name: pl.name,
        count: pl.sounds.size
      }))
      .sort((a, b) => a.name.localeCompare(b.name));

    const groupNames = this.manager.getSceneGroupNames(scene);
    const groups = groupNames.map((name) => {
      const docs = this.manager.getGroupDocuments(name, scene);
      const state = this.manager.getGroupState(name, scene);
      const pl = state.playlistId ? game.playlists.get(state.playlistId) : null;
      const tracks = (pl?.sounds?.contents ?? []).map((s) => ({
        id: s.id,
        name: s.name,
        path: s.path
      }));

      const members = docs.map((d) => ({
        id: d.id,
        hidden: Boolean(d.hidden),
        locked: Boolean(d.locked),
        label:
          d.name?.trim() ||
          (d.path ? decodeURIComponent(d.path.split("/").pop() ?? d.path) : `AmbientSound (${d.id.slice(0, 6)})`)
      }));

      const lockStatus = this.manager.getGroupLockStatus(name, scene);
      let lockTooltip = "Travar todos os AmbientSounds do grupo no mapa";
      if (lockStatus.mixed) {
        lockTooltip = `Misto (${lockStatus.lockedCount}/${lockStatus.total} travados) — clique para destravar todos`;
      } else if (lockStatus.allLocked) {
        lockTooltip =
          lockStatus.total > 0
            ? `Grupo travado (${lockStatus.total}/${lockStatus.total}) — clique para destravar todos`
            : "Grupo configurado como travado — novos sons herdarão o Lock (clique para destravar)";
      }

      const duration = this.manager.getGroupDuration(name);
      const currentTime = this.manager.getGroupCurrentTime(name);
      const modeInfo = MODE_META[state.mode] ?? MODE_META.sequential;
      const volModeInfo = VOLUME_MODE_META[state.volumeMode] ?? VOLUME_MODE_META.relative;

      const currentTrackLabel = state.trackPath
        ? decodeURIComponent(state.trackPath.split("/").pop() ?? state.trackPath)
        : "Sem arquivo";

      return {
        name,
        count: docs.length,
        expanded: this._expandedGroups.has(name),
        members,
        allHidden: docs.length > 0 && docs.every((d) => d.hidden),
        allLocked: lockStatus.allLocked,
        anyLocked: lockStatus.anyLocked,
        lockMixed: lockStatus.mixed,
        lockTooltip,
        playlistId: state.playlistId,
        soundId: state.soundId,
        tracks,
        currentTrackLabel,
        playing: state.playing,
        mode: state.mode,
        modeLabel: modeInfo.label,
        modeIcon: modeInfo.icon,
        volumeMode: state.volumeMode,
        volumeModeLabel: volModeInfo.label,
        volumeModeIcon: volModeInfo.icon,
        volumeModeShort: volModeInfo.short,
        volumeDisabled: state.volumeMode === VOLUME_MODES.DISABLED,
        volume: state.volume,
        volumePercent: Math.round(state.volume * 100),
        duration: duration > 0 ? duration : 100,
        hasDuration: duration > 0,
        currentTime: duration > 0 ? Math.min(currentTime, duration) : 0,
        currentTimeFormatted: formatTime(currentTime),
        durationFormatted: duration > 0 ? formatTime(duration) : "--:--"
      };
    });

    return {
      sceneName: scene?.name ?? "Nenhuma cena ativa",
      playlists,
      groups
    };
  }

  /** @override */
  _onRender(context, options) {
    super._onRender(context, options);
    const root = this.element;
    if (!root) return;

    // Drag & drop AmbientSounds from sidebar onto any group card
    root.querySelectorAll(".asg-group-card").forEach((card) => {
      const groupName = card.dataset.group;
      if (!groupName) return;

      card.addEventListener("dragover", (ev) => {
        ev.preventDefault();
        ev.dataTransfer.dropEffect = "move";
        card.classList.add("is-drag-over");
      });

      card.addEventListener("dragleave", (ev) => {
        if (!card.contains(ev.relatedTarget)) {
          card.classList.remove("is-drag-over");
        }
      });

      card.addEventListener("drop", async (ev) => {
        ev.preventDefault();
        card.classList.remove("is-drag-over");

        const soundId = extractDroppedSoundId(ev);
        if (!soundId) {
          ui.notifications.warn("Arraste um AmbientSound da barra lateral de Placeables.");
          return;
        }

        const added = await this.manager.addSoundsToGroup(groupName, [soundId]);
        if (added > 0) {
          ui.notifications.info(`AmbientSound adicionado ao grupo "${groupName}".`);
          this.render();
        }
      });
    });

    // Playlist selector change
    root.querySelectorAll(".asg-playlist-select").forEach((el) => {
      el.addEventListener("change", async (ev) => {
        const groupName = ev.currentTarget.dataset.group;
        const playlistId = ev.currentTarget.value;
        await this.manager.setGroupPlaylist(groupName, playlistId);
        this.render();
      });
    });

    // Track selector change
    root.querySelectorAll(".asg-track-select").forEach((el) => {
      el.addEventListener("change", async (ev) => {
        const groupName = ev.currentTarget.dataset.group;
        const soundId = ev.currentTarget.value;
        if (!soundId) return;
        await this.manager.playTrack(groupName, soundId, { offset: 0 });
        this.render();
      });
    });

    // Spotify-style scrubber input/change
    root.querySelectorAll(".asg-scrubber").forEach((el) => {
      const groupName = el.dataset.group;

      el.addEventListener("pointerdown", () => {
        this._draggingGroups.add(groupName);
      });

      el.addEventListener("input", (ev) => {
        this._draggingGroups.add(groupName);
        const val = Number(ev.currentTarget.value) || 0;
        const card = ev.currentTarget.closest(".asg-group-card");
        const timeEl = card?.querySelector(".asg-time-current");
        if (timeEl) timeEl.textContent = formatTime(val);
      });

      el.addEventListener("change", async (ev) => {
        const val = Number(ev.currentTarget.value) || 0;
        this._draggingGroups.add(groupName);
        try {
          await this.manager.seekGroup(groupName, val);
        } finally {
          this._draggingGroups.delete(groupName);
        }
      });

      el.addEventListener("pointercancel", () => {
        this._draggingGroups.delete(groupName);
      });
    });

    // Volume slider
    root.querySelectorAll(".asg-volume-slider").forEach((el) => {
      el.addEventListener("input", (ev) => {
        const val = Number(ev.currentTarget.value) || 0;
        const label = ev.currentTarget.parentElement?.querySelector(".asg-volume-label");
        if (label) label.textContent = `${Math.round(val * 100)}%`;
      });

      el.addEventListener("change", async (ev) => {
        const groupName = ev.currentTarget.dataset.group;
        const val = Number(ev.currentTarget.value) || 0;
        await this.manager.setGroupVolume(groupName, val);
      });
    });

    this._startTicker();
  }

  /** @override */
  async close(options = {}) {
    this._stopTicker();
    this._draggingGroups.clear();
    return super.close(options);
  }

  /**
   * Smoothly update progress bars and timestamps every 250ms without full re-render.
   */
  _startTicker() {
    this._stopTicker();
    this._ticker = setInterval(() => {
      const root = this.element;
      if (!root || !canvas?.scene) return;

      root.querySelectorAll(".asg-group-card").forEach((card) => {
        const groupName = card.dataset.group;
        if (!groupName || this._draggingGroups.has(groupName)) return;

        const duration = this.manager.getGroupDuration(groupName);
        const currentTime = this.manager.getGroupCurrentTime(groupName);

        const scrubber = card.querySelector(".asg-scrubber");
        const currEl = card.querySelector(".asg-time-current");
        const totalEl = card.querySelector(".asg-time-total");

        if (scrubber) {
          if (duration > 0) {
            scrubber.disabled = false;
            scrubber.max = String(duration);
            scrubber.value = String(Math.min(currentTime, duration));
          } else {
            scrubber.disabled = true;
          }
        }
        if (currEl) currEl.textContent = formatTime(currentTime);
        if (totalEl) totalEl.textContent = duration > 0 ? formatTime(duration) : "--:--";
      });
    }, 250);
  }

  _stopTicker() {
    if (this._ticker) {
      clearInterval(this._ticker);
      this._ticker = null;
    }
  }

  // --- Action Handlers ---

  static async _onCreateGroup() {
    if (!canvas?.scene) return;
    const result = await DialogV2.prompt({
      window: { title: "Novo Grupo de AmbientSound" },
      content: `
        <div class="form-group">
          <label for="asg-new-group-name">Nome do Grupo</label>
          <input id="asg-new-group-name" name="groupName" type="text" placeholder="Ex.: Pista Principal, Área VIP, Bar..." autofocus required />
        </div>
      `,
      ok: {
        label: "Criar Grupo",
        icon: "fa-solid fa-plus",
        callback: (event, button) => button.form.elements.groupName.value.trim()
      }
    }).catch(() => null);

    if (!result) return;
    await this.manager.createGroup(result);
    this.render();
  }

  static _onRefreshDeck() {
    this.render();
  }

  static _onToggleMembers(event, target) {
    const groupName = target.dataset.group;
    if (!groupName) return;
    if (this._expandedGroups.has(groupName)) {
      this._expandedGroups.delete(groupName);
    } else {
      this._expandedGroups.add(groupName);
    }
    this.render();
  }

  static async _onAddSelected(event, target) {
    const groupName = target.dataset.group;
    if (!groupName) return;

    const selectedIds = getSelectedAmbientSoundIds();
    if (!selectedIds.length) {
      ui.notifications.warn(
        "Selecione um ou mais AmbientSounds no mapa (camada de Sons) ou na sidebar antes de clicar em +."
      );
      return;
    }

    const added = await this.manager.addSoundsToGroup(groupName, selectedIds);
    ui.notifications.info(`${added} AmbientSound(s) adicionado(s) ao grupo "${groupName}".`);
    this.render();
  }

  static _onFocusMember(event, target) {
    this.manager.focusSound(target.dataset.soundId);
  }

  static async _onRemoveMember(event, target) {
    await this.manager.removeSoundFromGroup(target.dataset.soundId);
    this.render();
  }

  static _onPingGroup(event, target) {
    this.manager.pingGroup(target.dataset.group);
  }

  static async _onToggleLockGroup(event, target) {
    await this.manager.toggleLockGroup(target.dataset.group);
    this.render();
  }

  static async _onToggleMuteGroup(event, target) {
    await this.manager.toggleMuteGroup(target.dataset.group);
    this.render();
  }

  static async _onDeleteGroup(event, target) {
    const groupName = target.dataset.group;
    if (!groupName) return;

    const confirmed = await DialogV2.confirm({
      window: { title: `Excluir grupo "${groupName}"?` },
      content: `<p>Os AmbientSounds serão apenas <strong>desvinculados</strong> deste grupo (nenhum som será apagado do mapa).</p>`
    }).catch(() => false);

    if (!confirmed) return;
    this._expandedGroups.delete(groupName);
    await this.manager.deleteGroup(groupName);
    this.render();
  }

  static async _onPrevTrack(event, target) {
    await this.manager.stepTrack(target.dataset.group, -1);
    this.render();
  }

  static async _onTogglePlay(event, target) {
    await this.manager.togglePlay(target.dataset.group);
    this.render();
  }

  static async _onNextTrack(event, target) {
    await this.manager.stepTrack(target.dataset.group, 1);
    this.render();
  }

  static async _onCycleMode(event, target) {
    await this.manager.cycleMode(target.dataset.group);
    this.render();
  }

  static async _onCycleVolumeMode(event, target) {
    await this.manager.cycleVolumeMode(target.dataset.group);
    this.render();
  }
}
