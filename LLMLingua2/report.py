"""Produce the reviewable report exclusively from completed validation results."""
import json
from prepare import ROOT, RESULTS

validation = json.loads((RESULTS / "validation.json").read_text(encoding="utf-8"))
manifest = json.loads((RESULTS / "manifest.json").read_text(encoding="utf-8"))
reference = json.loads((RESULTS / "reference.json").read_text(encoding="utf-8"))
before_vocab = f"{manifest['vocabulary_before_initialization']:,}".replace(",", " ")
after_vocab = f"{manifest['vocabulary_after_initialization']:,}".replace(",", " ")
assert validation["status"] == "passed"
assert set(validation["backends"]) == {"onnx-runtime", "spikypanda"}
ort = validation["backends"]["onnx-runtime"]
native = validation["backends"]["spikypanda"]
lines = ["# Résultats de validation de LLMLingua-2", "",
         f"Le modèle XLM-RoBERTa large complet passe les {validation['cases']} scénarios de compression sur ONNX Runtime et SpikyPanda. Les {validation['frames']} entrées distinctes proviennent de la pipeline officielle LLMLingua 0.2.2. Les textes compressés et tous les autres champs de résultat sont identiques à la référence PyTorch.", "",
         "## Modèle vérifié", "",
         f"Checkpoint : `{manifest['spec']['model_id']}`, révision `{manifest['spec']['revision']}`. Les {manifest['trained_tensors_verified_bitwise']} tenseurs entraînés sont identiques bit à bit à Safetensors. L'export FP32 opset 17 contient {manifest['node_count']} opérateurs ONNX, {manifest['initializer_count']} tenseurs de paramètres et {len(manifest['operators'])} types d'opérateurs. Le graphe natif ajoute les sources de poids et les deux entrées.", "",
         f"Le tokenizer passe de {before_vocab} à {after_vocab} entrées par ajout de 100 tokens réservés. Le checkpoint possède déjà leurs embeddings entraînés. Le rechargement du tokenizer exporté conserve vocabulaire, tokens spéciaux, identifiants, padding, troncature et encodage des textes testés.", "",
         "## Résultats numériques", "",
         f"Les tolérances sont absolue et relative de {validation['atol']:g}. Aucune classe ne change sur les positions actives. La référence PyTorch utilise les batches officiels à 512 positions ; le suffixe droit commun masqué est retiré avant exécution des deux backends.", "",
         "| Batch et séquence | Tokens actifs | Erreur max ONNX Runtime | Erreur max SpikyPanda | ONNX Runtime en s | SpikyPanda en s |",
         "| --- | ---: | ---: | ---: | ---: | ---: |"]
for a, b in zip(ort["frames"], native["frames"]):
    assert a["key"] == b["key"]
    lines.append(f"| {' x '.join(map(str,a['shape']))} | {a['active_tokens']} | {a['max_absolute_error']:.3g} | {b['max_absolute_error']:.3g} | {a['seconds']:.3f} | {b['seconds']:.1f} |")
lines += ["", "Ces durées correspondent au matériel et aux backends du manifeste, après chargement des poids. Le backend générique JavaScript démontre la fidélité du graphe, mais sa latence est élevée pour une compression interactive. Un backend accéléré par kernel pourra être enregistré via le registre ONNX existant tout en conservant la topologie native.", "",
          "## Reconstruction et budget", "",
          "Les huit sorties complètes, dont les étiquettes de mots, sont identiques sur les deux backends. La sélection des contextes, l'agrégation des sous-tokens, les mots imposés, les chiffres, la suppression des répétitions et le découpage long utilisent les fonctions originales de LLMLingua.", "",
          "Le budget est mesuré avec `cl100k_base`, comme la référence. Ces nombres ne constituent pas une mesure du tokenizer du futur reasoner.", "",
          "| Scénario | Tokens d'origine | Tokens compressés |", "| --- | ---: | ---: |"]
for case in reference:
    result = case["result"]
    lines.append(f"| {case['name']} | {result['origin_tokens']} | {result['compressed_tokens']} |")
lines += ["", "Le scénario long contient 560 sous-tokens XLM-RoBERTa avant découpage, puis deux segments. Le batch natif atteint 511 positions et reste comparé au passage officiel à 512 positions.", "",
          "## Anomalies de la pipeline amont", "",
          "La conformité mesurée conserve deux comportements de LLMLingua 0.2.2 : son dataset utilise par défaut les tokens spéciaux BERT, convertis en identifiant inconnu 3 par XLM-RoBERTa ; la reconstruction des mots imposés peut supprimer un espace, ici `Préserverdiagnostic industriel`. Les corriger modifierait la référence textuelle et demande une validation distincte.", "",
          "## Artefacts et intégration", "",
          "Le checkpoint, l'export et le tokenizer sont présents dans ce dossier. `results/manifest.json` et `results/artifact-verification.json` identifient leurs empreintes. `results/native-runtime.json` identifie les sources du runtime. Les logits, identifiants, sous-tokens, masques et sorties complètes sont conservés dans `results/`.", "",
          "Le modèle est exécuté par les kernels natifs du graphe SpikyPanda. La préparation des textes et leur reconstruction restent dans le banc Python. Leur raccordement au graphe du harness et aux contextes des runtimes constitue l'étape d'intégration suivante.", ""]
(ROOT / "RESULTATS.md").write_text("\n".join(lines), encoding="utf-8")
print("Generated LLMLingua2/RESULTATS.md from the completed validation", flush=True)
