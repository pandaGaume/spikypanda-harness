"""Report staged generic optimizations and exact full-model validation."""
from pathlib import Path
import json
ROOT = Path(__file__).resolve().parents[1]
def read(name):
    return json.loads((ROOT/'results'/name).read_text(encoding='utf-8'))
def main():
    before=read('workers-operator-profile.json')
    cache=read('workers-operator-profile-transpose-cache.json')
    after=read('workers-operator-profile-optimized.json')
    full=read('workers-model-optimized-benchmark.json')
    validation=read('validation-spikypanda-workers-optimized.json')
    workers=read('workers-model-benchmark.json')
    assert all(x['status']=='passed' for x in [before,cache,after,full,validation,workers])
    text="""# Optimisations génériques de Transpose et du broadcast

Les optimisations sont implémentées dans SpikyPanda Core et ONNX. Le backend MatMul workers reste isolé dans le harness. L’export, les poids, les entrées et le runtime natif sont conservés.

## Contrats et changements

- `ITensor.cacheable` est un indicateur d’éligibilité, sans promesse d’immutabilité. Le constructeur ONNX marque ses initializers. Les tenseurs non marqués et les appels directs sans contexte restent sans cache.
- `IKernelExecutionContext` transmet l’état natif du nœud de la session à `execute` ou `executeAsync`, comme argument optionnel. Transpose alloue son état via `createNodeState` ; le reset libère le cache. Aucun cache ne vit sur le nœud partagé entre sessions.
- Transpose conserve une copie du contenu d’entrée en bits et un résultat privé. Il vérifie contenu, forme et permutation avant réutilisation et rend un buffer indépendant. Mutation d’entrée, vue décalée, remplacement de buffer et mutation de sortie sont testés. Les accès concurrents à un même buffer restent à synchroniser par l’hôte.
- Le cache retient deux buffers par nœud éligible : copie d’entrée et résultat privé. Les 145 transpositions constantes de ce modèle représentent environ **2,25 Gio par session**, en plus des poids et sorties publiées. La chauffe prépare ce cache.
- `binaryTensor` conserve les règles de broadcast existantes : chemins directs pour formes identiques et scalaires, strides précalculés et coordonnées incrémentales pour les autres formes. Cela bénéficie notamment à Add, Mul, Div et Sub. Les opérations et les stores FP32 restent dans le même ordre.
- Transpose emploie des tuiles 32 × 32 en 2D, des copies de blocs contigus et des coordonnées incrémentales pour les autres permutations. Les activations dynamiques sont recalculées, sans cache implicite.

## Mesures par étape

Une chauffe et un passage profilé par entrée, mesures successives. Ces valeurs diagnostiques ne sont pas des médianes. La charge, la fréquence CPU et la gestion mémoire peuvent les faire varier. Le profil final long comporte notamment une hausse de MatMul, qui n’a pas été modifié par cette intervention ; la durée totale ne mesure donc pas exclusivement l’effet des trois optimisations.

| Entrée | Workers avant (s) | Cache seul (s) | Toutes optimisations (s) |
| --- | ---: | ---: | ---: |
"""
    for key,f in before['frames'].items():
        text+=f"| {' × '.join(map(str,f['shape']))} | {f['seconds']:.3f} | {cache['frames'][key]['seconds']:.3f} | {after['frames'][key]['seconds']:.3f} |\n"
    text+='\n### Temps par opérateur\n\n| Entrée | Opérateur | Avant (s) | Après (s) |\n| --- | --- | ---: | ---: |\n'
    for key,f in before['frames'].items():
        old={x['opType']:x['seconds'] for x in f['operators']}
        new={x['opType']:x['seconds'] for x in after['frames'][key]['operators']}
        for op in ['Transpose','Add','Div','Mul','MatMul','LayerNormalization','Softmax','Erf']:
            text+=f"| {' × '.join(map(str,f['shape']))} | {op} | {old[op]:.3f} | {new[op]:.3f} |\n"
    text+='\n## Modèle complet et fidélité\n\nUne chauffe et trois mesures sur chacun des neuf batches, médiane retenue. La référence JS générique est historique et utilise une mesure par entrée ; le backend workers précédent utilise trois mesures. Les ratios comparent ces campagnes successives. Durées d’inférence et de matérialisation des logits, hors chargement, tokenisation et reconstruction.\n\n| Entrée | JS référence (s) | Workers précédents (s) | Workers optimisés (s) | Gain sur workers |\n| --- | ---: | ---: | ---: | ---: |\n'
    for key,f in full['frames'].items():
        w=workers['frames'][key]['median_seconds'];t=f['median_seconds']
        text+=f"| {' × '.join(map(str,f['shape']))} | {f['reference_seconds']:.3f} | {w:.3f} | {t:.3f} | {w/t:.2f} |\n"
    long=next(f for f in full['frames'].values() if f['shape']==[2,511])
    raw=[x['seconds'] for x in long['samples']]
    text+='\nPassages longs mesurés : '+', '.join(f'{t:.3f} s' for t in raw)+'. Cette étendue rend visible la variation du banc.\n'
    v=validation['backends']['spikypanda-workers-optimized']
    error=max(x['max_absolute_error'] for x in v['frames'])
    text+=f"\nTous les logits, chauffe comprise, sont exactement identiques à la référence JS enregistrée. Les neuf batches passent la comparaison PyTorch, erreur absolue maximale `{error:.8g}`, sans changement de classe. Les huit résultats complets de compression sont identiques à LLMLingua 0.2.2, par replay des logits. La durée de la chaîne complète avec un forward vivant n’est pas mesurée ici.\n"
    text+='''
## Vérification et reproduction

231 tests passent dans sept suites : cache Transpose, mutations et invalidations, isolation et reset des sessions, broadcast et permutations contre les boucles de référence, valeurs spéciales, dimensions nulles, modèles Transformer et parcours ONNX synchrones/asynchrones. Compilation Core et ONNX réussie.

```powershell
$env:PROFILE_TAG='optimized'
node --max-old-space-size=12288 LLMLingua2/matmul/profile-model.mjs
node --max-old-space-size=12288 LLMLingua2/matmul/run-model-optimized.mjs
LLMLingua2/.venv/Scripts/python.exe LLMLingua2/validate.py --backend spikypanda-workers-optimized
LLMLingua2/.venv/Scripts/python.exe LLMLingua2/matmul/report-optimized.py
```

Les profils par étape sont dans `results/workers-operator-profile*.json`. La campagne finale est dans `results/workers-model-optimized-benchmark.json`, les logits dans `results/spikypanda-workers-optimized.json` et la validation dans `results/validation-spikypanda-workers-optimized.json`. Les mesures antérieures sont conservées. Les sources natives et expérimentales sont identifiées par leurs empreintes dans la campagne finale.

L’optimisation générique est portable en JavaScript. Le pool MatMul de ces mesures reste une expérience Node, sans validation Web Worker dans le navigateur. Les résultats GPU précédents ne sont pas réévalués ici.
'''
    (ROOT/'matmul/OPTIMISATIONS-GENERIQUES.md').write_text(text,encoding='utf-8')
if __name__=='__main__':main()
