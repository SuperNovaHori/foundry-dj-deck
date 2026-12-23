import { MODULE_ID } from "./constants.js";
import { AmbientSoundGroupManager } from "./sync-manager.js";
import { AmbientSoundGroupsApp } from "./dj-deck.js";
import { injectAmbientSoundGroupField } from "./config-injection.js";
import { enhanceAmbientSoundsSidebar } from "./sidebar-grouping.js";

let manager = null;
let deckApp = null;
let sidebarRefreshTimer = null;

function openDeck() {
  if (!deckApp) {
    deckApp = new AmbientSoundGroupsApp(manager);
  }
  deckApp.render({ force: true });
}

function refreshDeckIfOpen() {
  if (deckApp?.rendered) {
    deckApp.render();
  }
}

function scheduleSidebarEnhance(preferredRoot = null) {
  if (!manager || !game.user?.isGM) return;
  if (sidebarRefreshTimer) clearTimeout(sidebarRefreshTimer);
  sidebarRefreshTimer = setTimeout(() => {
    enhanceAmbientSoundsSidebar(manager, preferredRoot);
  }, 60);
}

Hooks.once("init", () => {
  game.settings.register(MODULE_ID, "mirrorPlaylists", {
    name: "Espelhar controles da aba Playlists",
    hint: "Quando ativado, dar Play/Pause em uma Playlist vinculada a um grupo (inclusive do Soundscape Adventure) controla automaticamente o grupo de AmbientSounds e silencia a faixa global.",
    scope: "world",
    config: true,
    type: Boolean,
    default: true
  });
});

Hooks.once("ready", () => {
  manager = new AmbientSoundGroupManager();
  manager.init();

  const mod = game.modules.get(MODULE_ID);
  if (mod) {
    mod.api = {
      manager,
      openDeck
    };
  }

  scheduleSidebarEnhance();
  console.info(`[${MODULE_ID}] Ready.`);
});

// Add DJ Deck button to Ambient Sound Controls (Foundry V13/V14 record-based controls)
Hooks.on("getSceneControlButtons", (controls) => {
  if (!game.user.isGM) return;

  const soundControls = Array.isArray(controls)
    ? controls.find((c) => c.name === "sounds")
    : controls?.sounds;

  if (!soundControls?.tools) return;

  const toolDef = {
    name: "ambientSoundGroups",
    title: "Ambient Sound Groups (DJ Deck)",
    icon: "fa-solid fa-sliders",
    button: true,
    visible: game.user.isGM,
    onChange: () => openDeck()
  };

  if (Array.isArray(soundControls.tools)) {
    soundControls.tools.push(toolDef);
  } else {
    soundControls.tools.ambientSoundGroups = toolDef;
  }
});

// Inject "Grupo de Áudio" field into AmbientSound configuration dialog
Hooks.on("renderAmbientSoundConfig", (app, html) => {
  injectAmbientSoundGroupField(app, html);
});

// Enhance Foundry V14 Placeables / Ambient Sounds sidebar whenever it renders
Hooks.on("renderApplicationV2", (app, element) => {
  if (!manager || !game.user?.isGM) return;
  const ctorName = app?.constructor?.name ?? "";
  if (
    /Placeable|AmbientSound|Sidebar/i.test(ctorName) ||
    app?.tabName === "sounds" ||
    app?.documentName === "AmbientSound"
  ) {
    scheduleSidebarEnhance(element);
  }
});

// Keep clients synchronized when joining/switching scenes
Hooks.on("canvasReady", () => {
  manager?.syncAllGroupsOnCanvasReady();
  refreshDeckIfOpen();
  scheduleSidebarEnhance();
});

// Refresh DJ Deck and Sidebar grouping when AmbientSounds or Scene flags change
Hooks.on("createAmbientSound", () => {
  refreshDeckIfOpen();
  scheduleSidebarEnhance();
});
Hooks.on("updateAmbientSound", (doc, changes) => {
  manager?.handleManualAmbientSoundUpdate(doc, changes);
  refreshDeckIfOpen();
  scheduleSidebarEnhance();
});
Hooks.on("deleteAmbientSound", () => {
  refreshDeckIfOpen();
  scheduleSidebarEnhance();
});
Hooks.on("updateScene", (scene, changes) => {
  if (scene.id === canvas?.scene?.id && changes?.flags?.[MODULE_ID]) {
    refreshDeckIfOpen();
    scheduleSidebarEnhance();
  }
});

// Optional mirroring when GM triggers tracks directly in Playlists / Soundscape Adventure
Hooks.on("updatePlaylistSound", (playlistSound, changes) => {
  manager?.handlePlaylistSoundUpdate(playlistSound, changes);
});
