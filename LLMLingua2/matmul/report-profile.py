"""Render the measured full-model operator profile."""
from pathlib import Path
import json
import math
import onnx
ROOT=Path(__file__).resolve().parents[1]
def main():
    r=json.loads((ROOT/'results/workers-operator-profile.json').read_text(encoding='utf-8'))
    assert r['status']=='passed'
    model=onnx.load(str(ROOT/'exports/model.onnx'),load_external_data=False)
    static={x.name for x in model.graph.initializer}
    metadata={}
    for node in model.graph.node:
        constant=node.op_type=='Constant' or (bool(node.input) and all(not x or x in static for x in node.input))
        for output in node.output:
            metadata[output]={'constant':constant,'opType':node.op_type}
            if constant: static.add(output)
    sections=[]
    for key,f in r['frames'].items():
        sections.append(f"## Batch {' × '.join(map(str,f['shape']))}\n")
        sections.append(f"Durée totale : **{f['seconds']:.3f} s**. Temps dans les appels de nœuds : {f['node_seconds']:.3f} s. Hors appels de nœuds : {f['outside_nodes_seconds']:.3f} s. Matérialisation finale : {f['materialize_seconds']:.6f} s.\n")
        sections.append('| Opérateur | Appels | Temps (s) | Part du total | Éléments de sortie cumulés |\n| --- | ---: | ---: | ---: | ---: |')
        for a in f['operators']:
            sections.append(f"| {a['opType']} | {a['calls']} | {a['seconds']:.4f} | {100*a['seconds']/f['seconds']:.1f} % | {a['output_elements']:,} |")
        sections.append('\n### Nœuds les plus coûteux\n\n| Nœud | Opérateur | Entrées | Temps (s) |\n| --- | --- | --- | ---: |')
        for a in f['top_nodes'][:10]:
            sections.append(f"| {a['id']} | {a['opType']} | `{a['input_shapes']}` | {a['seconds']:.4f} |")
        sections.append('\n### Origine des transpositions\n\n| Origine | Appels | Temps (s) | Volume de sortie FP32 (Mio) |\n| --- | ---: | ---: | ---: |')
        for label,is_static in [('Paramètres et constantes',True),('Activations dynamiques',False)]:
            ns=[n for n in f['nodes'] if n['opType']=='Transpose' and metadata[n['id']]['constant']==is_static]
            sections.append(f"| {label} | {len(ns)} | {sum(n['seconds'] for n in ns):.3f} | {sum(n['output_elements'] for n in ns)*4/2**20:.1f} |")
        groups={}
        for n in f['nodes']:
            if n['opType'] not in ('Add','Mul','Div'):continue
            shapes=n['input_shapes']
            if len(shapes)!=2:continue
            if shapes[0]==shapes[1]:label='Deux formes identiques'
            elif any(x is not None and math.prod(x)==1 for x in shapes):label='Un opérande scalaire'
            else:label='Broadcast de formes différentes'
            g=groups.setdefault(label,{'calls':0,'seconds':0})
            g['calls']+=1;g['seconds']+=n['seconds']
        sections.append('\n### Famille Add, Mul, Div\n\n| Formes des opérandes | Appels | Temps (s) |\n| --- | ---: | ---: |')
        for label,g in sorted(groups.items(),key=lambda x:-x[1]['seconds']):
            sections.append(f"| {label} | {g['calls']} | {g['seconds']:.3f} |")
        g=f['main_gc']
        sections.append(f"\nGC observé sur le thread principal : {g['events']} événements, {g['seconds']:.3f} s cumulées. Ce temps recouvre les appels de nœuds et/ou le runtime : il ne faut pas l’ajouter au total. Les GC des workers ne sont pas capturés.\n")
        sections.append(f"Mémoire RSS aux frontières : {f['memory_before']['rss']/2**30:.2f} → {f['memory_after']['rss']/2**30:.2f} Gio. Ces instantanés ne mesurent pas le pic mémoire.\n")
    text="""# Profil des opérateurs LLMLingua-2 avec MatMul workers

Le modèle exact est exécuté par le runtime natif SpikyPanda. MatMul conserve le backend isolé à huit workers ; les autres kernels restent génériques. Un passage de chauffe puis un passage profilé sont exécutés pour une entrée courte et le batch 2 × 511. Chaque passage doit conserver exactement tous les logits de la référence JavaScript enregistrée.

Les temps sont mesurés autour de `execute` ou `executeAsync` de chaque nœud, en conservant son mode synchrone ou asynchrone. Ils incluent allocations, GC et attentes éventuelles pendant cet appel. Les métadonnées de formes sont collectées hors de ce chronomètre, mais dans la durée totale. Le reliquat inclut scheduler, transport interne, instrumentation et gestion mémoire ; il ne constitue pas une mesure exclusive du scheduler. Le temps des MatMul inclut leur préparation et l’attente des workers.

Ce profil diagnostique utilise une mesure par entrée, après chauffe. Les médianes du banc précédent restent dans [WORKERS-MODELE.md](WORKERS-MODELE.md). Chargement des poids, tokenisation et reconstruction sont exclus des durées.

"""+'\n'.join(sections)+"""
## Priorités issues du profil

1. **Spécialiser le broadcast de Add, Div et Mul.** Sur le batch long, cette famille représente 86,49 s, soit 67,4 % du total. Le kernel actuel calcule deux index multidimensionnels par élément, même pour des formes identiques ou un scalaire. Des chemins directs, puis des boucles à strides précalculés pour le masque et les biais, sont les premiers candidats. Le profil mesure le temps complet de ces kernels ; il ne sépare pas encore la part de l’indexation de celle des accès mémoire et allocations.
2. **Réutiliser les transpositions constantes dans la session du backend.** Les 145 nœuds concernés coûtent 7,42 s sur l’entrée courte et 8,46 s sur l’entrée longue. Ils produisent 1152 Mio par passage. Le graphe et ses nœuds restent présents ; une réutilisation demande un contrat explicite d’immutabilité, de version et de durée de vie. Le packing de B constant par MatMul constitue une optimisation distincte, à coordonner avec cette préparation.
3. **Optimiser les transpositions dynamiques.** Elles coûtent 6,48 s sur le batch long. Examiner d’abord les permutations réelles et les boucles spécialisées, puis l’intérêt du parallélisme.
4. **Traiter ensuite LayerNormalization, Softmax et Erf.** Leurs coûts respectifs sur le batch long sont 2,13 s, 1,91 s et 1,13 s. Gather et les opérateurs de formes sont secondaires sur ces deux entrées.

Les priorités diffèrent selon l’entrée : les poids transposés dominent le texte court, les opérations élémentaires sur les activations dominent le long. Le reliquat hors appels de nœuds est de 0,078 s et 0,122 s ; ce passage ne désigne donc pas le scheduler comme le principal coût. Les durées GC observées recouvrent les autres mesures et restent partielles.

Ces optimisations sont proposées, pas implémentées par cette campagne. Toute variante devra conserver son backend isolé et être comparée à la référence générique sur les logits et les reconstructions.

## Reproduction et données

```powershell
node --max-old-space-size=12288 LLMLingua2/matmul/profile-model.mjs
LLMLingua2/.venv/Scripts/python.exe LLMLingua2/matmul/report-profile.py
```

Les durées par nœud, formes, contrôles de fidélité, empreintes des sources, snapshots mémoire et événements GC sont conservés dans `results/workers-operator-profile.json`. Aucun kernel générique n’est modifié par ce profilage.
"""
    (ROOT/'matmul/PROFIL-OPERATEURS.md').write_text(text,encoding='utf-8')
if __name__=='__main__': main()
