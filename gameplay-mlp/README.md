# MLP de gameplay WebGPU : 32, 32, 16, 16

PrÃ©parÃ© et vÃ©rifiÃ© le 12 octobre 2026.

Le [modÃ¨le JSON](model.json) dÃ©finit le rÃ©seau :

```text
observations [batch,32]
  -> Gemm, 32 neurones -> ReLU
  -> Gemm, 16 neurones -> ReLU
  -> Gemm, 16 scores d'intention
```

La sortie est linÃ©aire. Aucun Softmax, Sigmoid ou choix d'action n'est ajoutÃ©
implicitement. La rÃ¨gle qui transforme ces 16 scores en actions appartient au
graphe de gameplay.

Le rÃ©seau comporte 1 792 poids et 64 biais, soit 1 856 paramÃ¨tres et 7 424 octets
en FP32. Les poids fournis par le test sont dÃ©terministes et non entraÃ®nÃ©s.
Ils servent Ã  valider le calcul, pas Ã  dÃ©montrer un comportement de personnage.
`materializeModel(spec, weights)` accepte un ensemble complet de poids entraÃ®nÃ©s
par nom : `W1`, `b1`, `W2`, `b2`, `W3`, `b3`. Les matrices sont stockÃ©es dans
l'ordre `[neurones_sortie, entrees]` et les Gemm utilisent `transB=1`.

## Kernel gÃ©nÃ©rique et graphe natif

Le changement dans SpikyPanda ONNX ajoute **Gemm** aux opÃ©rateurs WebGPU gÃ©nÃ©riques.
Il calcule `alpha * A * B + beta * C`, avec `transA`, `transB` et un biais optionnel
broadcastable vers la sortie. Ce contrat est celui de
[Gemm dans ONNX](https://onnx.ai/onnx/operators/onnx__Gemm.html).

Le shader est spÃ©cialisÃ© selon les formes et attributs, jamais selon les poids
ou la topologie du MLP. Une invocation produit un Ã©lÃ©ment de sortie et effectue
le produit scalaire correspondant. Ce chemin vise les petites couches denses ;
il ne remplace pas le MatMul tuilÃ© pour les grandes matrices.

Le code gÃ©nÃ©rique reste dans le dÃ©pÃ´t SpikyPanda :

- `packages/dev/onnx/src/onnx/backends/webgpu/operators.shader.ts` : Gemm WGSL.
- `packages/dev/onnx/src/onnx/backends/webgpu/webgpu.backend.ts` : exÃ©cution
  existante et diagnostic public `inspect()` des allocations.

`mlp.mjs` utilise `OnnxGraphBuilder`, le registre natif, `DeviceOpNode`, `Session`
et `attachComputeBackend`. Le modÃ¨le garde ses trois Gemm et ses deux ReLU,
soit cinq dispatches par infÃ©rence. Le rÃ©seau entier n'est pas remplacÃ© par
un shader opaque. Aucun solveur ou scheduler supplÃ©mentaire n'est introduit.

## Contextes et durÃ©e de vie

Une mÃªme instance de graphe est utilisÃ©e par plusieurs sessions indÃ©pendantes.
Les poids rÃ©sidents immuables sont partagÃ©s, tandis que les entrÃ©es, sorties,
buffers et rÃ©sultats des kernels appartiennent aux sessions natives.

`createMlp({core, onnx, backend, model})` emprunte un backend. Pour le rendu,
l'hÃ´te peut fournir `WebGpuBackend.create(device)` avec le `GPUDevice` de son
moteur 3D. Le helper ne ferme pas ce backend ni le device lorsqu'il ferme le MLP.
Un accÃ¨s concurrent au backend doit Ãªtre organisÃ© par l'hÃ´te ; les adaptateurs
de test mettent les calculs en file par opÃ©ration.

```javascript
const mlp = await createMlp({core, onnx, backend, model});
const session = mlp.createSession();
const result = await mlp.infer(session, {
  shape: [1, 32],
  data: observations32 // Float32Array de 32 valeurs finies
});
try {
  const cpu = await result.read(); // lecture explicite des 16 scores
  applyIntentions(cpu.data);
} finally {
  await result.release();
}
await mlp.close(); // avant fermeture du backend par son propriÃ©taire
```

La propriÃ©tÃ© `result.intentions` reste un tenseur GPU si le consommateur suivant
s'exÃ©cute sur GPU. Ne libÃ©rer le rÃ©sultat qu'aprÃ¨s sa consommation. Une entrÃ©e
dÃ©jÃ  rÃ©sidente peut Ã©galement Ãªtre fournie ; elle reste la propriÃ©tÃ© de l'appelant.
Le helper refuse de rÃ©utiliser une session tant que son rÃ©sultat prÃ©cÃ©dent n'a
pas Ã©tÃ© libÃ©rÃ©, mais d'autres sessions peuvent progresser.

## Validation et mesures

Les rapports [NVIDIA direct](result-nvidia-direct.json) et
[Intel direct](result-intel-direct.json) vÃ©rifient :

- 24 cas Gemm comparÃ©s Ã  une rÃ©fÃ©rence indÃ©pendante, couvrant les transpositions,
  coefficients et biais scalaire, par colonne, par ligne ou complet.
- Deux cas supplÃ©mentaires : sortie vide et dimension de contraction nulle.
- Refus des dimensions, biais, attributs et poids invalides.
- Le MLP complet comparÃ© au graphe CPU pour des lots de 1, 16, 64 et 256.
- Deux sessions simultanÃ©es sur les mÃªmes nÅ“uds, avec des observations et
  rÃ©sultats distincts.
- Six allocations de poids aprÃ¨s libÃ©ration des rÃ©sultats et zÃ©ro aprÃ¨s fermeture.

Les 51 cas d'opÃ©rateurs existants passent Ã©galement sur NVIDIA et Intel.

MÃ©dianes observÃ©es pour l'exÃ©cution directe, 5 chauffes et 40 mesures par lot :

| Personnages par lot | NVIDIA, donnÃ©es GPU | NVIDIA, aller-retour CPU | Intel, donnÃ©es GPU | Intel, aller-retour CPU |
| --- | --- | --- | --- | --- |
| 1 | 1,770 ms | 1,955 ms | 0,865 ms | 0,991 ms |
| 16 | 1,769 ms | 1,930 ms | 0,826 ms | 0,933 ms |
| 64 | 1,960 ms | 1,946 ms | 0,870 ms | 1,021 ms |
| 256 | 1,765 ms | 2,008 ms | 0,849 ms | 1,067 ms |

Les colonnes sont des sÃ©ries distinctes ; leurs mÃ©dianes ne doivent pas Ãªtre
soustraites pour estimer un coÃ»t de transfert. Les rapports contiennent Ã©galement
les p95 et les mesures CPU. Pour un personnage, le graphe CPU mesure environ
0,06 Ã  0,09 ms ; pour 256, environ 0,81 Ã  0,95 ms. Il reste compÃ©titif Ã  cette taille.

Ces mesures sont des latences du graphe natif, encodage et attente de fin GPU
inclus, aprÃ¨s prÃ©paration des poids et pipelines. Elles ne sont pas des temps
WGSL purs. L'aller-retour inclut upload des observations, lecture des intentions
et libÃ©ration des buffers. L'exÃ©cution rÃ©sidente utilise une entrÃ©e dÃ©jÃ  sur GPU,
n'effectue aucun transfert supplÃ©mentaire et mesure jusqu'Ã  la fin du travail
GPU, sans lecture des intentions.

Deux modes de test sont disponibles :

- `direct.mjs` : graphe et backend dans le mÃªme worker, sans messages JS entre
  chaque kernel. Il teste le backend portable recevant un device, plus proche
  d'une intÃ©gration avec un moteur 3D.
- `run.mjs` : transport Node/Dawn existant avec Ã©changes par opÃ©rateur. Ce
  transport peut dominer le coÃ»t d'un rÃ©seau aussi petit.

L'intÃ©gration Ã  une scÃ¨ne 3D et la rÃ©gularitÃ© des temps d'image ne sont pas
encore mesurÃ©es. Ce test n'entraÃ®ne pas le rÃ©seau et ne dÃ©finit pas les observations
du gameplay. Les deux cartes sont testÃ©es sÃ©parÃ©ment, pas en rendu/infÃ©rence
simultanÃ©s sur deux GPU.

## Reproduction

## Regrouper 20 infÃ©rences

Le MLP accepte directement une matrice d'observations `[20,32]` et produit
des intentions `[20,16]`. Chaque ligne reprÃ©sente un personnage indÃ©pendant
qui utilise les mÃªmes poids. Le batching ne fusionne pas les contextes de
gameplay : l'appelant conserve l'association entre une ligne, le personnage
et sa demande, puis redistribue les rÃ©sultats dans cet ordre.

```javascript
const packed = new Float32Array(20 * 32);
characters.forEach((character, index) => packed.set(character.observations, index * 32));
const result = await mlp.infer(session, {shape: [20, 32], data: packed});
try {
  const {data} = await result.read();
  characters.forEach((character, index) => {
    character.applyIntentions(data.subarray(index * 16, (index + 1) * 16));
  });
} finally {
  await result.release();
}
```

Attention Ã  la durÃ©e de vie des vues `subarray` si l'application conserve ou
modifie les scores : elle peut effectuer une copie explicite pour chaque personnage.

Le test dÃ©diÃ© compare 20 sessions appelÃ©es en concurrence et une session qui
traite un lot de 20, avec exactement les mÃªmes observations et poids. Les
sorties sont vÃ©rifiÃ©es contre la mÃªme rÃ©fÃ©rence CPU. Les temps incluent
upload, lecture des sorties, vÃ©rification numÃ©rique et libÃ©ration des buffers.
AprÃ¨s 3 chauffes, 12 mesures alternent l'ordre des deux modes :

| GPU | 20 sessions sÃ©parÃ©es | Un lot de 20 | Gain mÃ©dian |
| --- | --- | --- | --- |
| NVIDIA | 32,579 ms | 2,442 ms | 13,34 fois |
| Intel | 15,922 ms | 1,281 ms | 12,43 fois |

Les rapports [NVIDIA](batch20-nvidia-direct.json) et
[Intel](batch20-intel-direct.json) enregistrent les distributions et compteurs :

| Mode | Uploads | Lectures | Dispatches | Observations envoyÃ©es | Intentions lues |
| --- | --- | --- | --- | --- | --- |
| 20 sessions | 20 | 20 | 100 | 2 560 octets | 1 280 octets |
| Un lot de 20 | 1 | 1 | 5 | 2 560 octets | 1 280 octets |

Les six allocations de poids restent rÃ©sidentes dans les deux modes. Le gain
provient de l'amortissement des soumissions, transferts et traitements de graphe,
pas d'une rÃ©duction du volume total des observations. Le kernel Gemm distribue
les Ã©lÃ©ments des diffÃ©rentes lignes aux invocations GPU.

Ce test regroupe les demandes explicitement ; un collecteur automatique de
demandes provenant de sessions de gameplay distinctes n'est pas implÃ©mentÃ©.
Pour ce collecteur, la corrÃ©lation et le tick de chaque observation devront
Ãªtre conservÃ©s, et l'attente d'un lot devra avoir une limite pour Ã©viter de
retarder le gameplay. Des rÃ©seaux ayant des poids diffÃ©rents ne peuvent pas
Ãªtre regroupÃ©s par cette simple matrice de lignes.

Le graphe CPU pour un lot de 20 mesure ici une mÃ©diane de 0,132 Ã  0,190 ms.
Ces rÃ©sultats restent des mesures Node sur cette machine ; ils ne dÃ©montrent
pas encore les temps d'image lorsque le rendu 3D partage le GPU.

```powershell
npm run test:gameplay-mlp:batch20
```

## Reproduction

Depuis la racine du harness, aprÃ¨s compilation de SpikyPanda ONNX avec Gemm :

```powershell
npm run test:gameplay-mlp
```

Le test utilise le dÃ©pÃ´t SpikyPanda voisin ou `SPIKYPANDA_ROOT`, et les dÃ©pendances
Node/Dawn dÃ©jÃ  installÃ©es dans `LLMLingua2/gpu-node`. Aucun modÃ¨le LLMLingua,
Python ou fichier de poids volumineux n'est requis. Le JSON dÃ©clare la topologie ;
les poids de test sont gÃ©nÃ©rÃ©s Ã  partir de sa graine.

Pour comparer le transport par opÃ©rateur :

```powershell
npm run test:gameplay-mlp:worker
```

Les prÃ©fÃ©rences `high-performance` et `low-power` sÃ©lectionnent ici NVIDIA et
Intel. Le rapport enregistre l'adaptateur rÃ©ellement reÃ§u ; cette sÃ©lection
dÃ©pend de l'environnement et ne constitue pas une garantie pour les navigateurs.
