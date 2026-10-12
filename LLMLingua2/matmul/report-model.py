"""Report full-model MatMul workers measurements without changing baselines."""
from pathlib import Path
import json,statistics
ROOT=Path(__file__).resolve().parents[1]
def main():
    r=json.loads((ROOT/'results/workers-model-benchmark.json').read_text(encoding='utf-8'))
    validation=json.loads((ROOT/'results/validation-spikypanda-workers.json').read_text(encoding='utf-8'))
    assert r['status']=='passed' and validation['status']=='passed'
    ort=json.loads((ROOT/'results/onnx-runtime.json').read_text(encoding='utf-8'))
    gpu=json.loads((ROOT/'results/spikypanda-gpu.json').read_text(encoding='utf-8'))
    rows=[]
    for key,f in r['frames'].items():
        rows.append(f"| {' x '.join(map(str,f['shape']))} | {f['reference_seconds']:.3f} | {f['median_seconds']:.3f} | {f['speedup']:.2f} | {ort[key]['seconds']:.3f} | {gpu[key]['seconds']:.3f} |")
    detail=[]
    for f in r['frames'].values():
        detail.append(f"| {' x '.join(map(str,f['shape']))} | {statistics.median(s['matmul_seconds'] for s in f['samples']):.3f} | {statistics.median(s['other_seconds'] for s in f['samples']):.3f} |")
    backend=validation['backends']['spikypanda-workers']
    error=max(f['max_absolute_error'] for f in backend['frames'])
    text='''# LLMLingua-2 complet avec MatMul workers

Le même export FP32 XLM-RoBERTa large a été exécuté dans le graphe SpikyPanda complet. Seul MatMul utilise le backend expérimental à huit workers. Les autres opérateurs conservent leur implémentation générique. Les 391 initializers, les 2904 nœuds natifs et les entrées tokenisées restent ceux du banc exact.

## Comparaison des durées d'inférence

Une chauffe et trois mesures par batch, médiane retenue pour les workers. Les temps de référence JavaScript et ONNX Runtime CPU proviennent du passage précédent, avec une seule mesure par entrée. La colonne CUDA reprend sa médiane enregistrée précédemment. Ces ratios sont des comparaisons de bancs successifs, sans garantie de vitesse indépendante du matériel ou de ses conditions de charge.

| Batch x séquence | JS référence (s) | JS workers (s) | Gain | ORT CPU (s) | CUDA (s) |
| --- | ---: | ---: | ---: | ---: | ---: |
'''+ '\n'.join(rows)+'''

Les durées comprennent l'inférence native et la matérialisation des logits, après chargement des poids. Elles excluent la tokenisation et la reconstruction. Le pool persiste entre les passages ; B est packé et copié en mémoire partagée à chaque MatMul. Le cache de poids constants du microbenchmark n'est pas utilisé.

## Répartition mesurée

Chaque passage active 193 MatMul. Leur temps cumulé comprend packing, allocations, copies de A et B, dispatch et attente des workers. Le reste est la durée totale diminuée de ces appels ; il inclut les autres kernels, le scheduler, les publications et les coûts de gestion mémoire. Les médianes ci-dessous sont calculées séparément, elles ne s'additionnent donc pas nécessairement à la médiane totale.

| Batch x séquence | MatMul workers (s) | Reste du graphe (s) |
| --- | ---: | ---: |
'''+ '\n'.join(detail)+f'''

Cette répartition montre pourquoi le gain d'un kernel isolé ne se transpose pas directement à la durée du Transformer. Elle ne permet pas d'attribuer tout le reste à un opérateur précis : un profil plus détaillé serait nécessaire.

## Fidélité

Les logits de chaque passage, chauffe comprise, sont exactement égaux aux valeurs de la référence générique enregistrée : aucun élément numérique différent. Les neuf batches passent également la comparaison à PyTorch, avec une erreur absolue maximale sur les tokens actifs de `{error:.8g}` et aucun changement de classe.

La pipeline officielle LLMLingua 0.2.2 rejouée avec ces logits conserve les huit résultats complets, y compris textes compressés et étiquettes de mots. La tokenisation et la reconstruction sont vérifiées par ce replay, mais leur durée complète avec un forward workers vivant n'est pas mesurée par cette campagne.

Les anomalies amont documentées restent identiques. Aucune quantification ni réduction du modèle n'est introduite. Aucun kernel générique n'est modifié par cette expérience.

## Fichiers et reproduction

Les logits sont dans `results/spikypanda-workers.json`, les mesures et les empreintes dans `results/workers-model-benchmark.json`, la validation dans `results/validation-spikypanda-workers.json` et les sorties dans `results/reconstructed-spikypanda-workers.json`.

```powershell
node --max-old-space-size=12288 LLMLingua2/matmul/run-model.mjs
LLMLingua2/.venv/Scripts/python.exe LLMLingua2/validate.py --backend spikypanda-workers
LLMLingua2/.venv/Scripts/python.exe LLMLingua2/matmul/report-model.py
```

Le runtime reste `ComputeGraph.inferAsync`. Les backends sont sélectionnés dans une instance locale du registre. Cette campagne Node ne constitue pas une validation Web Worker ou WebGPU dans le navigateur.
'''
    (ROOT/'matmul/WORKERS-MODELE.md').write_text(text,encoding='utf-8')
    print(text.split('## Répartition mesurée')[0])
if __name__=='__main__': main()
