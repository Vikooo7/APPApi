# Machine Learning con agentes en Colab

Cómo usar **Google Colab + Data Science Agent** (Gemini) en el ML de RutaLog Perú, como propone la Semana 14:
*el agente acelera el código; el criterio lo pone el equipo.*

## 1. Abrir el notebook en Colab

[![Abrir en Colab](https://colab.research.google.com/assets/colab-badge.svg)](https://colab.research.google.com/github/Vikooo7/APPApi/blob/main/ml/RutaLog_ML.ipynb)

1. Clic en el botón (o en Colab: **Archivo → Abrir cuaderno → GitHub → `Vikooo7/APPApi`** → `ml/RutaLog_ML.ipynb`).
2. **Entorno de ejecución → Ejecutar todas.** La primera celda descarga el repositorio para tener `datos/` y `modelos/`.
3. Al final quedan en el panel de archivos (`/content/APPApi/ml/`):
   - `modelos/*.json`: lo que usa la API (ML-01, ML-02, ML-03).
   - `salidas/pronostico_ml.csv`: real vs. pronóstico por día y zona, que entra a Power BI como la tabla `pronostico_ml`.

## 2. Los tres niveles de IA en Colab

| Nivel | Para qué en RutaLog |
|---|---|
| **En la celda** (generar, explicar, corregir) | Explicar una celda del notebook o corregir un error, por ejemplo un `KeyError` de columna |
| **Colab Agent** (todo el cuaderno) | Agregar un gráfico o una métrica a varias celdas, por ejemplo la curva ROC de ML-01 |
| **Data Science Agent** (del CSV a un cuaderno completo) | Explorar `intentos.csv` y comparar modelos desde cero (demo de la sección 3) |

En los tres aparece **Aceptar / Aceptar y ejecutar**: nada corre sin tu clic. Verifica con tu cuenta que el
Data Science Agent esté disponible en Perú (requiere 18+, según país).

## 3. Demo guiada: riesgo de entrega fallida con criterio

Cuaderno **nuevo** en Colab → subir `ml/datos/intentos.csv` → panel de Gemini. Escribe un mensaje a la vez y revisa
cada plan antes de aceptar:

1. **Revisar los datos antes de modelar**
   > Carga intentos.csv. Muéstrame filas, columnas, tipos y nulos. No modifiques nada todavía.

   Debe decir 5,555 intentos (≈8 % fallidos). La columna `motivo` vacía **no es un nulo que haya que rellenar**: está vacía cuando la
   entrega no falló.

2. **Separar sin fuga de datos**
   > Quiero predecir la columna fallo. No uses motivo ni aviso_previo como variables: motivo solo se conoce
   > después del intento. Separa por tiempo: entrena con semana 1 a 9 y prueba con semana 10 a 12, no al azar.

3. **Métrica del negocio, no la de por defecto**
   > Compara regresión logística (con StandardScaler) y Random Forest. No uses accuracy: reporta recall de
   > fallidas, precisión y AUC. Elige el umbral que maximiza F2 sin marcar más del 30 % de las entregas; no uses 0.5.

4. **Comparar con nuestro notebook** (valores de control de `RutaLog_ML.ipynb`, semanas 10 a 12):

   | Métrica (regresión logística) | Valor esperado |
   |---|---|
   | AUC | ≈ 0.80 |
   | Umbral de riesgo alto | 0.11 |
   | Recall de fallidas | ≈ 0.57 |
   | Entregas marcadas | ≈ 14 % |

   Si el agente da algo muy distinto, busca la causa: casi siempre es fuga de datos, separación al azar o umbral 0.5.

5. **Que el resultado sirva para una decisión**
   > Grafica los coeficientes de la regresión logística. ¿Qué variable baja más el riesgo?

   Respuesta esperada: **confirmar el horario** (por eso la App Admin pide confirmación a las entregas de riesgo alto).

## 4. Dónde se equivoca el agente y cómo lo evita nuestro notebook

| Error típico | Ejemplo en RutaLog | Cómo lo resuelve `RutaLog_ML.ipynb` |
|---|---|---|
| Métrica equivocada | Reportar accuracy: con ~8 % de fallidas, decir "nunca falla" ya da ~92 % | ML-01 usa **recall** de fallidas y elige el umbral con **F2** |
| Fuga de datos | Usar `motivo` para predecir `fallo`, o `intentos` / `horas_entrega` para ML-02 | ML-01 solo usa lo que se sabe antes del intento; ML-02 solo lo que se sabe al registrar |
| Sin separar datos | Medir con los mismos datos con que entrenó | Separación **temporal**: semanas 1 a 9 entrenan, 10 a 12 prueban; ML-03 prueba con las 2 últimas semanas |
| Valores por defecto | Umbral 0.5 | Umbral 0.11 elegido por F2; nivel medio = la mitad (0.055) |
| Nulos rellenados | Rellenar `motivo` vacío | `motivo` no se usa como variable |
| Gráfico bonito | Un histograma que no apoya ninguna decisión | Coeficientes de ML-01 → aviso previo; real vs. pronóstico de ML-03 → cuántos couriers programar |

## 5. Del notebook a Power BI

`salidas/pronostico_ml.csv` → `bi/construir_bi.py` lo copia a `bi/datos/` → página **Pronóstico (ML-03)** del tablero.

Valores de control para comprobar las medidas DAX a mano (sin filtro de zona):

| Medida | Valor esperado | Cómo se calcula a mano |
|---|---|---|
| MAPE prueba | ≈ 12.1 % | Promedio de \|real − pronóstico\| / real en los 14 días de prueba |
| Pronóstico próximos 7 días | ≈ 457 envíos | Suma del pronóstico del 16 al 22 de noviembre |
| Couriers a programar | 6 | Día más cargado (viernes 20): por zona, envíos / 30 redondeado hacia arriba, y se suman |

## 6. Para el informe final: registro de uso de agentes

Llena una fila cada vez que uses un agente (la Semana 14 pide decir qué agentes, para qué y cómo se verificó):

| Fecha | Agente | Tarea | Qué aceptaste | Cómo lo verificaste |
|---|---|---|---|---|
| 25/11/2026 | Colab (ejecución) | Ejecutar `RutaLog_ML.ipynb` en Colab | Todas las celdas, sin cambios | Mismos resultados que en la PC: AUC ≈ 0.80, umbral 0.11, MAE 4.3 h, MAPE 12.2 % |
| 25/11/2026 | Data Science Agent | Revisar `intentos.csv` | Carga y resumen, sin modificar datos | 5,555 filas × 17 columnas; `motivo` solo tiene dato en las 445 fallidas: no se rellena |
| 25/11/2026 | Data Science Agent | Primer modelo (lo propuso por su cuenta) | Random Forest evaluado con exactitud y umbral 0.5 | Exactitud 93.0 %, apenas sobre el 92.6 % de decir siempre "no falla", y solo detecta el 22 % de las fallidas: **se descartó la exactitud como métrica** |
| 25/11/2026 | Data Science Agent | Comparar modelos sin `courier_id` (identificador) | Regresión logística y Random Forest, umbral por F2 con tope de 30 % | Regresión logística: recall 0.557, precisión 0.291, AUC 0.793, 14 % marcadas; casi igual al notebook (0.566 / 0.306 / 0.797 / 13.7 %). Random Forest: AUC 0.724 |
| 25/11/2026 | Data Science Agent | Coeficientes de la regresión logística | Gráfico y variable que más sube y más baja el riesgo | `confirmo_horario` baja más el riesgo (−0.85); `fallas_previas_destinatario` lo sube más (+0.62): justifica el aviso previo de la App Admin |
| 25/11/2026 | Data Science Agent | **Corrección:** franja como categoría, no como número | Reentrenar con `get_dummies` de franja | AUC de 0.793 a 0.801; riesgo en U: 8 h y 18 h son las franjas de mayor riesgo, 14 h la de menor |

Cuaderno con todo lo anterior y sus resultados: [`evidencia/RutaLog_ML01_DataScienceAgent.ipynb`](evidencia/RutaLog_ML01_DataScienceAgent.ipynb).

**Conclusión:** el agente escribió el código rápido, pero tres decisiones fueron del equipo: no usar la exactitud,
quitar un identificador de las variables y tratar la franja como categoría. Con esas correcciones el agente llegó al mismo
modelo que usa la API (regresión logística, AUC ≈ 0.80, `confirmo_horario` como variable clave).
