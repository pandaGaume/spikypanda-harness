# Compression complète en session CUDA chaude

Les 40 mesures de compression complète passent sous une seconde : huit scénarios, une chauffe et cinq mesures par scénario. Chaque appel calcule ses logits en direct dans le graphe SpikyPanda. Les sorties complètes restent identiques à la référence officielle, sans changement de classe. Aucun logit enregistré ne sert à produire les résultats.

| Scénario | Médiane (ms) | Maximum mesuré (ms) | Appels Transformer |
| --- | ---: | ---: | ---: |
| francais | 321 | 410 | 1 |
| english | 296 | 335 | 1 |
| forced-words-digits | 268 | 325 | 1 |
| multilingual-batch | 290 | 309 | 1 |
| context-selection | 612 | 632 | 2 |
| word-first-target-budget | 282 | 292 | 1 |
| forced-consecutive | 270 | 282 | 1 |
| chunking-over-512 | 350 | 374 | 1 |

Le chronomètre encadre `compress_prompt_llmlingua2`, de l'entrée texte à la sortie reconstruite avec étiquettes de mots. Il inclut tokenisation, budget, sélection des contextes, découpage, échanges Python/Node, parcours natif, kernels CUDA, retour des logits et reconstruction. Les assertions et l'écriture du rapport se font après le chronomètre. La sélection des contextes appelle deux fois le graphe ; le texte long utilise un batch de deux segments.

Le démarrage initial est exclu : 2,934 s pour la pipeline officielle puis 24,081 s pour le service, les poids et le graphe. La session et les poids restent résidents. Le travail hors forward prend environ 1 à 5 ms dans ce banc. Ces mesures sur huit scénarios ne garantissent pas la latence de textes arbitraires ou de requêtes concurrentes.

La pipeline officielle tourne sur CPU avec un thread PyTorch. Son forward appelle le graphe CUDA réel. Un modèle officiel sur CPU subsiste pour son API, en plus des copies de poids du builder et de CUDA. Ce banc ne constitue pas encore une capacité raccordée au broker.

La factory `graph.mjs` est partagée avec le banc d'inférence. Le serveur local `pipeline-server.mjs` fournit seulement une frontière de mesure. Il ne crée aucun protocole de discovery. Les kernels génériques restent inchangés.

Reproduction depuis le dépôt du harness, avec les artefacts et dépendances existants :

```powershell
LLMLingua2/.venv/Scripts/python.exe LLMLingua2/gpu/benchmark-pipeline.py
```

Les mesures, sorties, versions et empreintes sont dans `results/gpu-pipeline-benchmark.json`.

Ces mesures CUDA sont distinctes des résultats `onnx-runtime.json` : ces derniers utilisent explicitement `CPUExecutionProvider`. NumPy sert aux tableaux CPU ; le provider ONNX Runtime effectue le calcul de ce backend.
