# Foundry DJ Deck — Ambient Sound Groups (V14)

Módulo leve para **Foundry VTT V13/V14** que transforma múltiplos `AmbientSound`s do canvas em **grupos de áudio sincronizados** com controle estilo mesa de DJ.

## Recursos

- **Grupos de `AmbientSound`:** agrupe várias fontes sonoras no mapa (ex.: caixas de som de uma pista/rave, área VIP, corredores) preservando individualmente a posição X/Y, raio, atenuação por distância, *Scene Levels* e **`Muffled Effect`** (*Lowpass* atrás de paredes e portas).
- **Playlists em `AmbientSound`s:** vincule qualquer Playlist do Foundry (incluindo playlists geradas pelo *Soundscape Adventure*) a um grupo inteiro, com modos **Sequencial**, **Repetir Faixa** e **Aleatório (Shuffle)**.
- **Barra de tempo estilo Spotify (Scrubber):** pule para qualquer segundo da música com sincronização via socket para o GM e todos os jogadores, sobrescrevendo o offset nativo do `PointSoundSource#sync` da V14 para manter o tempo travado no DJ Deck.
- **3 modos de volume por grupo:**
  - **`Rel` (Mestre Relativo):** cada `AmbientSound` mantém seu volume base individual proporcionalmente ao controle mestre (`base × mestre`).
  - **`Uni` (Uniforme):** aplica o mesmo volume para todos os sons do grupo.
  - **`Off` (Desabilitado):** libera o controle individual de cada `AmbientSound`.
- **Fluxo rápido de organização:**
  - Crie grupos vazios direto no DJ Deck;
  - Arraste `AmbientSound`s da sidebar de Placeables para o card do grupo (ou clique em **`+`** para adicionar todos os selecionados de uma vez);
  - Seções colapsáveis por grupo + *"Sem Grupo"* na sidebar de *Ambient Sounds*;
  - Lista expansível de membros no card para localizar no mapa ou desvincular rapidamente.

## Instalação Manual

1. Copie a pasta do módulo para `Data/modules/ambient-sound-groups`.
2. Reinicie o Foundry VTT (ou volte à tela de *Setup*).
3. Ative **Ambient Sound Groups (Playlist Bridge)** em **Configure Settings → Manage Modules**.
4. Na barra esquerda, vá em **Ambient Sound Controls** e clique no botão **Ambient Sound Groups (DJ Deck)** (`fa-sliders`).
