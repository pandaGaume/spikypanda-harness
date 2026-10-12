# Parcours continu harness et LLMLingua ONNX

Test de principe exécuté le 11 octobre 2026. Il vérifie le parcours d'un même
graphe Core par des étapes de texte, des kernels ONNX et un reasoner MCP local.
La performance ou l'utilité de la compression ne sont pas le critère de succès.

```mermaid
flowchart LR
  P[Construction du prompt] --> T[Tokenisation]
  T --> I[input_ids et attention_mask]
  I --> O[2366 opérateurs ONNX LLMLingua]
  O --> L[Logits sur GPU]
  L --> R[Reconstruction du texte]
  R --> A[Reasoner local via broker]
```

Le bloc ONNX du schéma abrège des milliers de nœuds réellement présents dans
le graphe. L'exécution ne comporte aucun nœud conteneur qui appelle `inferAsync`
sur un autre graphe. Les opérateurs sont importés par `OnnxGraphBuilder`, puis
leurs nœuds et liens natifs rejoignent ceux du harness dans un
`RuntimeGraphBuilder`. Le parcours emploie le `Scheduler.RunStaticAsync` de Core.

## Déclaration et contexte

`flow.json` déclare les étapes, les connexions, la référence ONNX et les
transitions. Les factories de nœuds et liens passent par `NodeRegistry` et
`LinkRegistry`, avec la matérialisation native de Core. Les références aux
frontières ONNX désignent les instances créées par son builder. Le JSON est
complété avec les sources du modèle importé selon sa règle d'activation.

Les relations d'activation utilisent le port natif `_enable` pour ordonner les
sources ONNX après la tokenisation, y compris les opérateurs constants.
Les connexions internes du modèle restent celles de l'import ONNX. Aucun bloc
Transformer n'est remplacé par du code métier.

`FlowSession` hérite de `Session` et observe la livraison native des liens.
Une transition met à jour le domaine actif dans l'état de la session avant
de livrer la donnée. Les étapes vérifient ce domaine avant de travailler :

| Lien | Domaine cible |
|---|---|
| `harness-to-text` | texte, tokenisation |
| `text-to-tensor` | ONNX, calcul tensoriel |
| `tensor-to-text` | texte, reconstruction |
| `text-to-reasoner` | harness, appel MCP |

Prompts, résultats, corrélations, traces et ressources vivantes sont attachés
aux états des nœuds de la session. Le backend GPU reste attaché aux kernels
par le mécanisme existant `attachComputeBackend`. Les GPU handles ne sont pas
transportés vers le reasoner : les logits sont lus explicitement à la frontière
de reconstruction, puis le lien final transmet un texte et sa corrélation.

## Résultat vérifié

Le [résultat détaillé](result.json) contient les traces complètes des deux passages.

- Graphe ONNX complet avec ses poids FP32, 2 366 opérateurs exécutés par passage.
- 824 opérateurs WebGPU, les autres opérations de contrôle et de forme sur CPU.
- Deux prompts de contrôle, français et anglais, dans la même session.
- Texte compressé identique à la référence officielle LLMLingua pour chaque cas.
- Ordre vérifié : prompt, entrée tensorielle, kernels, retour au texte, reasoner.
- Corrélation correcte du texte reçu par le reasoner local.
- Après chaque passage, seules les allocations GPU des poids restent vivantes.
- Fermeture du backend, du worker texte, des clients MCP et du broker.

Les durées observées lors du premier passage réussi sont 1,276 s et 0,921 s.
Ce sont des durées fonctionnelles après préparation, pas des médianes de benchmark.

Le broker est réel et isolé sur localhost, démarré par son kit public
`startTestBroker`. La découverte utilise `providers_list` sur `_broker`.
L'appel au fournisseur utilise `McpClient` et le transport Streamable HTTP natif.
Le fournisseur de test emploie `DirectTransport`, `McpServerBuilder`,
`McpBehavior` et `McpAdapterBase`. Il enregistre le prompt reçu ; il n'exécute
aucun modèle de langage et aucun service externe n'est appelé.

Python fournit la tokenisation et la reconstruction officielles de LLMLingua.
Sa méthode `model.forward` attend les logits produits par les kernels du graphe
Core. Le modèle Python chargé sur CPU n'exécute donc pas l'inférence.

## Correction d'interopérabilité dans Core

Le test a révélé que `Kernel._gatherInputs` utilisait le port source pour placer
une entrée tensorielle, même lorsqu'un port destination numérique différent
était déclaré. Le masque d'attention venant du port 1 vers l'entrée 0 était
alors ignoré par le nœud d'entrée ONNX, qui produisait son tenseur par défaut.

`packages/dev/core/src/compute/compute.node.base.ts` dans le dépôt SpikyPanda
utilise maintenant le `toSlot` numérique pour l'ordre et le placement des entrées,
avec repli sur `slot` pour les liens existants. `outputIndex` continue à choisir
la sortie émise. Le test ciblé `slot-routing.test.mjs` inverse deux sorties vers
des entrées différentes et vérifie une soustraction non commutative.

## Portée de la preuve

Le changement de domaine et de capacité d'exécution est réel : étapes du harness,
pipeline texte, kernels CPU et worker WebGPU, puis appel MCP. La topologie est
continue et l'ordonnanceur est celui de Core.

Cette preuve conserve une seule classe de session Core spécialisée. Elle
**n'implémente pas encore le passage de relais vers une session autonome**.
Il faut distinguer ce changement de capacités d'exécution d'un transfert complet
du contexte vers un runtime autonome. Les liens de transition et leurs traces
fournissent un cas concret pour spécifier ce passage de relais. Le
[contrat proposé](../../doc/passage-de-relais.md) précise les paramètres de
décision, la responsabilité des sessions et les validations à implémenter.

Autres limites : deux prompts courts, une seule inférence batch par prompt,
pas de boucle de découpage pour les longs documents, pas de branche concurrente,
pas de graphe distant, pas de reprise durable et pas de véritable réponse LLM.
Les étapes du harness général restent la proposition existante ; ce test ajoute
quatre résolveurs expérimentaux isolés.

## Variante avec passage de relais et retour

La variante `--harness-relay` implémente maintenant le relais local avec retour.
Elle conserve exactement la même topologie plate : 2 763 nœuds et 4 337 liens.
Le [résultat du relais](relay-result.json) contient les traces de deux parcours
qui se chevauchent, chacun avec une session harness et une session ONNX distinctes.
La section précédente décrit uniquement la variante initiale `--harness-flow`.

```text
session harness : prompt -> tokenize ---- attente ----------------> reconstruct -> reasoner
                              |                                       ^
                              | relais des entrées                    | retour des logits
                              v                                       |
session ONNX :             input_ids / attention_mask -> opérateurs -> logits
```

`relay.json` déclare le départ et la destination du retour. Les connexions restent
celles de `flow.json` et de l'import ONNX. `relay.mjs` réalise la livraison entre
les sessions natives, conserve l'attente dans la source et vérifie les retours.
Il ne reconstruit pas la topologie et ne remplace pas le scheduler de Core.

Deux extensions localisées de Core rendent cette réalisation possible :

- `ISession.deliverLinkRefsAsync` est une frontière optionnelle de livraison
  asynchrone par lot. Le scheduler attend sa résolution pour cette session.
  Le regroupement permet de livrer le masque et les identifiants à la même cible.
- `Scheduler.RunStaticAsync(session, t, {nodes})` limite les activations aux
  nœuds confiés à une session, en conservant l'ordre natif et le graphe complet.
  Il refuse deux drivers simultanés pour une même session ; des sessions distinctes
  peuvent avancer indépendamment.

Dans chaque parcours, les quatre nœuds texte/harness sont exécutés par la source,
et les nœuds ONNX natifs par la cible. Les buffers de `reconstruct` restent dans
la source : son contexte texte y attend les logits. Le résultat revient par
`tensor-to-text` à son port 0, sans revenir dans `tokenize` ni dépiler une stack.
Les traces vérifient qu'aucun nœud de la source n'est exécuté entre l'acceptation
du relais et la reprise de cette continuation.

Chaque session harness dispose de son worker de tokenisation/reconstruction.
Chaque session ONNX dispose de son suivi des allocations intermédiaires.
Les 391 allocations de poids immuables sont partagées ; elles seules restent
vivantes après la fin des deux parcours. Les logits restent valides jusqu'à
leur lecture explicite par la reconstruction, avant libération.

Le transport Node GPU accepte désormais plusieurs appels concurrents et les
met en file par opération. Le worker GPU traite ces commandes successivement.
Le test démontre la progression entrelacée des sessions, pas l'exécution
simultanée de deux kernels sur le matériel. Une barrière d'admission propre
au test garantit que les deux relais sont acceptés avant la fin du premier.

Vérifications effectuées le 11 octobre 2026 :

- Deux inférences complètes : 2 366 opérateurs, dont 824 WebGPU, chacune.
- Textes français et anglais identiques à la référence officielle LLMLingua.
- Retour dans la bonne session harness et réception corrélée via le broker réel.
- Tests CPU : retours dans l'ordre inverse des départs, admission refusée,
  annulation isolée, résultats périmés ou dupliqués, destination non déclarée,
  portée invalide, driver concurrent d'une même session et résultat absent.
- Test GPU : appels concurrents, résultats distincts, reprise après un appel
  invalide et libération des allocations ; 51 cas d'opérateurs existants passent.

Limites : relais local sur graphe statique acyclique, une seule étape de relais
par session source, aucune reprise durable ni passerelle distante. Les champs
de sélection automatique, placement et budgets du brief restent proposés.
Le relais général n'est pas encore raccordé aux résolveurs du harness industriel.

```powershell
npm run test:harness-relay
```

Cette commande exige Core compilé avec les deux extensions décrites ci-dessus,
ainsi que les mêmes poids, dépendances et matériel WebGPU que le test initial.

## Reproduction

Les poids, l'export préparé, la venv et les dépendances WebGPU déjà utilisés par
les validations LLMLingua doivent être disponibles. Le dépôt SpikyPanda local
doit contenir la correction Core compilée. La dépendance de test
`@cyanmycelium/mcp-broker-provider` est résolue dans l'installation du broker local.

Depuis la racine du harness :

```powershell
npm run test:harness-onnx
```

Les fichiers d'implémentation sont `flow.mjs`, `flow.json`, `text-worker.py`
et `broker.mjs`. Le runner WebGPU existant active ce parcours avec `--harness-flow` ;
ses modes de mesure et de service ONNX restent disponibles.
