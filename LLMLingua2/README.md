# Validation de LLMLingua-2 dans SpikyPanda

Cette expérience vérifie le modèle Microsoft XLM-RoBERTa large MeetingBank avec ses poids entraînés, son tokenizer enrichi par LLMLingua-2, sa classification des tokens et la reconstruction du texte compressé. Le statut et les mesures du dernier passage sont dans `results/validation.json` ; le succès exige que tous les contrôles numériques et toutes les reconstructions passent.

Le passage complet est réussi : **8 scénarios, 9 batches, aucun changement de classe et 8 reconstructions identiques sur chacun des deux backends**. Voir [les mesures et limites](RESULTATS.md). L'erreur absolue maximale sur les tokens actifs est de `6,62e-5` pour SpikyPanda et de `5,06e-5` pour ONNX Runtime.

## Modèle et export exact

Le checkpoint est `microsoft/llmlingua-2-xlm-roberta-large-meetingbank`, révision `ebaba9b0e874dadd3003ffcff828e4397e568089`. La référence logicielle est LLMLingua 0.2.2 avec Transformers 4.44.2. L'export utilise PyTorch 2.11.0, l'attention eager, l'opset ONNX 17 et des poids FP32. Batch et longueur de séquence sont dynamiques. Aucune couche n'est supprimée et aucune quantification n'est appliquée.

L'export est produit localement depuis le checkpoint, après l'initialisation officielle. Celle-ci ajoute `[NEW0]` à `[NEW99]` au tokenizer, qui passe de 250 002 à 250 102 entrées. Ce checkpoint possède déjà 250 102 lignes d'embeddings : les 100 lignes réservées sont donc entraînées et restent inchangées. Chaque tenseur entraîné est comparé bit à bit au fichier Safetensors avant l'export ; les lignes réservées sont également identifiées par leur SHA-256. La graine 42 de l'initialisation officielle est enregistrée, sans introduire de poids aléatoires dans cet export.

La topologie est dans `exports/model.onnx` et tous ses paramètres dans `exports/weights.bin`. Le fichier externe contourne la limite de taille du protobuf. Le manifeste inventorie les opérateurs du fichier réel, les noms de paramètres, les versions et les empreintes du checkpoint, des poids exportés, des tokenizers et des sources amont.

Sources : [checkpoint Microsoft à la révision fixée](https://huggingface.co/microsoft/llmlingua-2-xlm-roberta-large-meetingbank/tree/ebaba9b0e874dadd3003ffcff828e4397e568089), [implémentation Microsoft LLMLingua](https://github.com/microsoft/LLMLingua).

## Comparaisons

`prepare.py` exécute la compression officielle avec PyTorch et capture les identifiants, masques, sous-tokens et logits réellement utilisés. Il compare ensuite ONNX Runtime à cette référence. `run-spikypanda.mjs` charge exactement le même ONNX et ses poids externes dans `OnnxGraphBuilder`, puis exécute les kernels natifs par `ComputeGraph.infer`. ONNX Runtime n'intervient pas dans ce calcul natif.

`validate.py` compare les logits et les classes, puis rejoue la pipeline officielle en lui fournissant les logits de chaque backend. La tokenisation, les regroupements de sous-tokens, les seuils, la sélection des contextes et la reconstruction restent ceux de LLMLingua. Tous les champs du résultat doivent être identiques à la référence, y compris le texte compressé, les étiquettes de mots et le nombre de tokens.

Les tolérances numériques sont fixées à `atol=5e-4` et `rtol=5e-4`. Aucun changement de classe n'est accepté sur les tokens actifs. Les huit scénarios couvrent le français, l'anglais, un batch multilingue, les mots imposés avec plusieurs sous-tokens, les chiffres, la sélection des contextes, un budget explicite, l'agrégation du premier sous-token, les répétitions imposées et un texte de 560 sous-tokens qui déclenche le découpage au-delà de 512.

La pipeline prépare des batches paddés à 512. L'adaptateur retire uniquement leur suffixe droit commun entièrement masqué. Les logits actifs sont comparés à ceux du passage PyTorch original à 512 positions. Les résultats sont replacés à leur longueur originale avant reconstruction ; le masque exclut les positions retirées. Le scénario long conserve les séquences proches de la limite, sans remplacer le modèle par une version réduite.

## Anomalie des tokens spéciaux dans la référence

Dans LLMLingua 0.2.2, `TokenClfDataset` reçoit implicitement `model_name="bert-base-multilingual-cased"`, y compris lorsque le compressor utilise XLM-RoBERTa. Il insère donc `[CLS]`, `[SEP]` et `[PAD]`, qui deviennent tous l'identifiant inconnu `3`. Les tokens natifs de XLM-RoBERTa sont `<s>=0`, `</s>=2` et `<pad>=1`.

La validation conserve ce comportement amont pour comparer exactement la pipeline publiée. Elle ne vaut pas validation d'une pipeline qui corrigerait ces tokens spéciaux. Ce changement devra posséder sa propre référence avant intégration dans le harness. Les identifiants effectifs sont visibles dans `results/frames.json` et le diagnostic est enregistré dans le manifeste.

Le scénario des mots imposés expose aussi une concaténation amont : la sortie contient `Préserverdiagnostic industriel` sans espace entre les deux premiers mots. Le remplacement du token réservé ne rétablit pas le marqueur de début de mot de XLM-RoBERTa. Ce résultat est conservé dans la comparaison exacte ; une correction de reconstruction devra être testée séparément.

## Fichiers

| Chemin | Contenu |
| --- | --- |
| `model.json` | Identité du checkpoint et choix d'export |
| `cases.json` | Scénarios et paramètres de compression |
| `models/xlm-roberta-large/` | Poids Safetensors et tokenizer d'origine |
| `exports/tokenizer/` | Tokenizer réellement utilisé après ajout des tokens réservés |
| `exports/model.onnx`, `exports/weights.bin` | Export exact et poids externes |
| `results/manifest.json` | Inventaire, versions et empreintes |
| `results/frames.json` | Entrées réellement tokenisées et logits PyTorch |
| `results/reference.json` | Sorties de la compression officielle |
| `results/onnx-runtime.json`, `results/spikypanda.json` | Logits des deux backends et durées |
| `results/reconstructed-*.json` | Textes et étiquettes reconstruits par backend |
| `results/validation.json` | Résultat des assertions et erreurs mesurées |
| `results/native-runtime.json` | Version Node et empreintes des sources SpikyPanda |
| `results/artifact-verification.json` | Contrôle des tailles et SHA-256 des fichiers locaux |

Les répertoires de poids, d'export, de cache et de l'environnement Python sont exclus de Git mais restent présents localement. Les scripts et les résultats de contrôle sont conservés dans le dépôt. Prévoir plusieurs gigaoctets de disque et de mémoire pour les poids et les tenseurs intermédiaires.

Les nombres `origin_tokens` et `compressed_tokens` utilisent l'encodage `cl100k_base` de tiktoken, comme la référence officielle, et non le tokenizer XLM-RoBERTa du classifieur. L'encodage et son cache sont identifiés dans le manifeste. Le budget du LLM destinataire devra utiliser son propre tokenizer lors du raccordement au harness.

## Reproduction sous PowerShell

Depuis le dépôt du harness, avec Python 3.12 et Node disponibles :

```powershell
python -m venv --system-site-packages LLMLingua2/.venv
LLMLingua2/.venv/Scripts/python.exe -m pip install -r LLMLingua2/requirements.txt
LLMLingua2/.venv/Scripts/python.exe LLMLingua2/download_model.py
LLMLingua2/.venv/Scripts/python.exe LLMLingua2/prepare.py
node --max-old-space-size=12288 LLMLingua2/run-spikypanda.mjs
LLMLingua2/.venv/Scripts/python.exe LLMLingua2/validate.py
LLMLingua2/.venv/Scripts/python.exe LLMLingua2/verify_artifacts.py
LLMLingua2/.venv/Scripts/python.exe LLMLingua2/report.py
```

SpikyPanda Core et ONNX doivent avoir été compilés. Le script retrouve le dépôt voisin `../../../spikypanda` relativement à ce dossier ; `SPIKYPANDA_ROOT` permet de choisir un autre emplacement. Les versions et empreintes effectives du passage font foi dans les fichiers de résultat. La variante CUDA de PyTorch et le matériel du passage sont enregistrés dans le manifeste.

Si le téléchargement Hugging Face reste bloqué, `download_weights.py` permet de télécharger les poids directement à la révision fixée et vérifie leur SHA-256 avant de publier le fichier. Les fichiers JSON et le tokenizer proviennent de `download_model.py`.

## Portée pour le harness

Le Transformer est exécuté comme un graphe de kernels SpikyPanda. La préparation des textes et la reconstruction sont encore exercées par Python dans cette expérience de conformité. Leur raccordement en nœuds du graphe hétérogène, la discovery du broker et le transport des contextes entre runtimes restent des étapes d'intégration distinctes.

Ces vérifications établissent la fidélité numérique et textuelle sur les scénarios enregistrés. La conservation de la qualité des réponses du reasoner sur des tâches industrielles demande un banc métier utilisant son tokenizer destinataire.

## Backend CUDA isolé

Le même export est également validé avec des kernels CUDA sélectionnés par le registre, exécutés par le runtime asynchrone natif. Les sources, les mesures et les limites sont dans [gpu/README.md](gpu/README.md). Les résultats CPU précédents sont conservés.

## Étude des backends accélérés

L’[étude CPU natif et WebGPU](../doc/etude-backends-cpu-natif-webgpu.md) décrit les possibilités de réutilisation de MLAS, la gestion des threads et les contraintes mémoire du modèle dans le navigateur. Les vérifications de sources et de poids sont reproductibles avec `research/analyse-backends.py`. Cette étude reste distincte des backends effectivement exécutés.

## MatMul JavaScript optimisé et workers

Le [banc MatMul isolé](matmul/README.md) compare la référence générique, un microkernel par blocs et des pools de 1, 2, 4 ou 8 workers. Les résultats conservent exactement les valeurs de la référence sur les entrées testées. Ils distinguent le coût de préparation des poids du calcul avec B déjà préparé.

Le [test du modèle complet avec huit workers](matmul/WORKERS-MODELE.md) conserve exactement les logits de la référence JavaScript et les huit sorties LLMLingua-2. L’inférence du batch long passe de 661,5 à 122,9 secondes ; les batches courts atteignent 10,6 à 12,3 secondes. Les autres kernels restent génériques.

Le [rapport des optimisations génériques](matmul/OPTIMISATIONS-GENERIQUES.md) conserve les comparaisons avant/après du cache Transpose, du broadcast et des permutations. Les logits et les reconstructions du backend optimisé sont validés dans une campagne distincte des résultats initiaux.

## Préoptimisation avant runtime

Le [contrat IOptimizer et la préparation des poids](optimization/RESULTATS.md) remplacent les transpositions constantes par des initializers déjà transposés. Le modèle préparé est conservé dans `exports/preoptimized/`, avec sa validation et ses mesures distinctes.

## MatMul Node GPU et WebGPU

Le [backend Node GPU isolé](gpu-node/README.md) compare CUDA natif et le même shader WebGPU sur NVIDIA et Intel. Les [gains mesurés](gpu-node/RESULTATS.md) sont comparés au CPU JavaScript optimisé avec huit workers, avec et sans préparation préalable des poids.
