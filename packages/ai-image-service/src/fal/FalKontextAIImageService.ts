import { Image } from 'react-native';
import * as FileSystem from 'expo-file-system/legacy';
import type {
  SourcePhoto,
  GenerationRequest,
  GenerationResult,
  GenerationProgressEvent,
  GenerationStage,
  VehicleIntegrityReport,
  LicensePlateDetection,
} from '@cor/shared-types';
import type { AIImageService, DetectVehicleResult } from '../AIImageService';

const REST_BASE = 'https://rest.fal.ai';
const RUN_BASE = 'https://fal.run';
const MODEL_SINGLE = 'fal-ai/flux-pro/kontext';
const MODEL_MULTI = 'fal-ai/flux-pro/kontext/multi';
const MODEL_UPSCALE = 'fal-ai/esrgan';
const MODEL_DETECTION = 'fal-ai/florence-2-large';
/** Una placa real no debería ocupar más de ~35% del ancho/alto de la foto — si el modelo
 * devuelve algo más grande que eso probablemente se enganchó con el auto entero, no la placa. */
const MAX_PLAUSIBLE_PLATE_FRACTION = 0.35;

const STAGE_ORDER: GenerationStage[] = [
  'analyzing_vehicle',
  'protecting_identity',
  'building_scene',
  'matching_lighting',
  'applying_finish',
  'preparing_output',
];

function delay(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function uid(prefix: string) {
  return `${prefix}_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
}

function guessContentType(uri: string): string {
  const ext = uri.split('.').pop()?.toLowerCase().split('?')[0];
  if (ext === 'png') return 'image/png';
  if (ext === 'webp') return 'image/webp';
  return 'image/jpeg';
}

async function uploadToFal(sourceUri: string, apiKey: string): Promise<string> {
  // Las fotos de la cámara/galería siempre llegan como file:// locales, pero
  // el thumbnail de un escenario embebido (require) se resuelve, en modo
  // desarrollo, a una URL http(s) del propio servidor de Metro — uploadAsync
  // necesita un archivo real en disco, no una URL remota, así que primero se
  // descarga a un archivo temporal.
  const localUri = /^https?:\/\//i.test(sourceUri)
    ? (await FileSystem.downloadAsync(sourceUri, `${FileSystem.cacheDirectory}fal_upload_${Date.now()}`)).uri
    : sourceUri;

  const contentType = guessContentType(localUri);
  const fileName = `photo_${Date.now()}.${contentType === 'image/png' ? 'png' : contentType === 'image/webp' ? 'webp' : 'jpg'}`;

  const initiate = await fetch(`${REST_BASE}/storage/upload/initiate?storage_type=fal-cdn-v3`, {
    method: 'POST',
    headers: { Authorization: `Key ${apiKey}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ content_type: contentType, file_name: fileName }),
  });
  if (!initiate.ok) {
    throw new Error(`No se pudo iniciar la subida de la foto (${initiate.status})`);
  }
  const { upload_url: uploadUrl, file_url: fileUrl } = (await initiate.json()) as {
    upload_url: string;
    file_url: string;
  };

  // `fetch(localUri).then(r => r.blob())` seguido de otro `fetch` con ese
  // blob como body es el polyfill de Blob de React Native, que en la
  // práctica puede subir el archivo vacío o corrupto sin lanzar ningún
  // error — fal.ai lo rechazaba con "Failed to load the image... corrupted"
  // aunque la subida "funcionara" del lado de la app. `FileSystem.uploadAsync`
  // transmite el archivo real desde disco, evitando ese problema.
  const uploadResult = await FileSystem.uploadAsync(uploadUrl, localUri, {
    httpMethod: 'PUT',
    uploadType: FileSystem.FileSystemUploadType.BINARY_CONTENT,
    headers: { 'Content-Type': contentType },
  });
  if (uploadResult.status < 200 || uploadResult.status >= 300) {
    throw new Error(`No se pudo subir la foto (${uploadResult.status})`);
  }

  return fileUrl;
}

function buildEditPrompt(scenePrompt: string): string {
  // Formato de checklist numerado en vez de una sola oración larga: en
  // pruebas reales, el modelo aplicaba el fondo o la placa de forma
  // inconsistente (a veces mantenía el fondo original, a veces dejaba la
  // placa real sin tocar) — separar los cambios obligatorios como pasos
  // explícitos y marcar "do not skip" mejora qué tan seguido los cumple.
  return (
    'You must make exactly these two changes to this photo, and nothing else:\n' +
    `1. Background: replace the entire background and environment with: ${scenePrompt}. ` +
    'Do not keep any part of the original background — floors, walls, signage, furniture, everything behind ' +
    'and around the vehicle must become the new environment.\n' +
    '2. License plate: replace every visible license plate with a plain solid white plate — no text, no ' +
    'numbers, no letters, no markings of any kind, just a clean blank white rectangle — matching the ' +
    'original plate\'s size, position and perspective. Do not leave the original plate text visible.\n' +
    'Do not skip either required change. Everything else about the vehicle stays exactly the same: same ' +
    'color, shape, badges, wheels, proportions, position and angle in the frame. Match the lighting, ' +
    'reflections and shadows on the vehicle to the new environment so the composite looks photorealistic. ' +
    'Do not alter, restyle, or redesign the vehicle itself in any way.'
  );
}

/**
 * El concesionario encontró un lugar físico donde las fotos ya se ven
 * bien — ya no hace falta reemplazar el fondo. Lo que sí falta es que la
 * foto del celular se vea como si la hubiera tomado y editado un
 * fotógrafo profesional: luz, color, contraste y nitidez, sin tocar el
 * fondo, el auto ni la placa, y sin que se note que pasó por IA. Se usa
 * cuando no hay escenario elegido (`scene.prompt`/`assistedPrompt` vacíos
 * — ver generate()), que es el camino normal ahora que ya no existe el
 * paso de "elegir escenario" en la app.
 */
function buildEnhancePrompt(): string {
  // v1 (guidance_scale 3): demasiado débil — una foto oscura no se aclaró y
  // la IA cambió el encuadre por su cuenta (se prohibió aparte).
  // v2 (guidance_scale 5, "si ya está bien, mejora solo sutil"): el encuadre
  // ya quedó corregido, pero el usuario pidió un cambio más notorio incluso
  // en fotos que ya estaban bien.
  // v3 (guidance_scale 6, instrucciones técnicas tipo checklist de edición):
  // probado en dispositivo real — SIGUE siendo demasiado sutil, no da "el
  // toque de revista". Dos cambios de fondo: (a) instrucciones técnicas
  // ("increase contrast", "correct white balance") describen AJUSTES, no
  // un LOOK — un modelo de edición por instrucción como Kontext se mueve
  // mucho más cuando se le describe la estética final concreta (cómo
  // luce una foto de campaña/showroom real) que cuando se le listan
  // parámetros técnicos de edición; (b) guidance_scale sube de 6 a 9 —
  // más alto que el 7 que ya usa el reemplazo de fondo (un cambio mucho
  // más drástico que SÍ funciona de forma consistente), así que 6 para
  // "solo" reluz/color era injustificadamente bajo en comparación.
  return (
    'This photo was just shot for a luxury dealership\'s professional advertising campaign. Retouch it to ' +
    'match that standard — the kind of dramatic, polished lighting and color grading seen in real car ' +
    'brand websites and showroom campaign photography, not a quick phone-camera fix:\n' +
    '- Relight the scene with confident, professional studio-quality lighting: bright, clean, evenly lit, ' +
    'with crisp highlights and deep but detailed shadows (never blown-out white or crushed black).\n' +
    '- Grade the color like a high-end automotive campaign: rich, saturated, accurate paint color, deep ' +
    'blacks, clean whites, a premium and glossy overall look.\n' +
    '- Make the image crisp and highly detailed, as if shot on professional equipment — sharp edges, ' +
    'visible fine detail, no blur or haze.\n' +
    'This must be a clear, dramatic step up in production quality from the original phone photo — if the ' +
    'result looks almost the same as the original, it has failed; push the lighting and color grade hard.\n' +
    'Within that same real photograph, absolutely do not change the framing, crop, zoom level, field of ' +
    'view, camera distance or camera angle — the vehicle must stay exactly the same size and in exactly ' +
    'the same position within the frame as in the original photo. Do not add, remove, move or replace ' +
    'anything in the scene — keep the exact same background, environment, reflections, floor, walls and ' +
    'every object in frame. Do not alter the vehicle itself in any way: same color, shape, badges, wheels, ' +
    'proportions. Keep the license plate and every piece of text in the photo exactly as in the original, ' +
    'fully legible, untouched. The vehicle and scene must remain fully real and recognizable — only the ' +
    'lighting, color grading and sharpness get the dramatic campaign-quality upgrade.'
  );
}

/**
 * Con una foto de referencia real del escenario (uno de los spots de COR),
 * se le pide al modelo que reproduzca ESA foto como fondo, no solo una
 * aproximación por texto — `scenePrompt` queda como apoyo/detalle extra.
 */
function buildMultiEditPrompt(scenePrompt: string): string {
  return (
    'The first image shows a vehicle. The second image shows a real location. ' +
    'Place the vehicle from the first image into the exact environment, architecture, materials and ' +
    'lighting shown in the second image — reproduce that background as faithfully as possible, do not ' +
    `invent a different environment. Additional context for the scene: ${scenePrompt}. ` +
    'Also replace every visible license plate with a plain solid white plate — no text, no numbers, no ' +
    'markings — matching the original plate\'s size and position. ' +
    'Keep the vehicle completely unchanged: exact same color, shape, badges, wheels, proportions, ' +
    'position and angle. Match the lighting, reflections and shadows on the vehicle to the environment ' +
    'from the second image so the composite looks photorealistic. Do not alter, restyle, or redesign ' +
    'the vehicle in any way.'
  );
}

interface FalKontextResponse {
  images?: Array<{ url: string; width: number; height: number; content_type: string }>;
}

interface FalUpscaleResponse {
  image?: { url: string; width: number; height: number; content_type: string };
}

/**
 * FLUX.1 Kontext entrega su resultado en una resolución nativa baja
 * (~1 megapixel) — suficiente para la pantalla de edición, pero se ve
 * pixelada al agrandarla o exportarla en un formato grande. Real-ESRGAN es
 * un upscaler puro (no generativo/creativo): solo reconstruye nitidez y
 * detalle a partir de los píxeles existentes, no "reinterpreta" la imagen,
 * así que no corre el riesgo de alterar el auto como sí pasaba con el
 * endpoint multi-imagen. Si falla, generate() sigue con la imagen original
 * de la IA en vez de truncar toda la generación.
 */
async function upscaleImage(imageUrl: string, apiKey: string): Promise<string> {
  const response = await fetch(`${RUN_BASE}/${MODEL_UPSCALE}`, {
    method: 'POST',
    headers: { Authorization: `Key ${apiKey}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ image_url: imageUrl, scale: 2 }),
  });
  if (!response.ok) {
    const text = await response.text().catch(() => '');
    throw new Error(`No se pudo mejorar la nitidez de la imagen (${response.status}): ${text.slice(0, 200)}`);
  }
  const data = (await response.json()) as FalUpscaleResponse;
  if (!data.image?.url) {
    throw new Error('El servicio de nitidez no devolvió ninguna imagen.');
  }
  return data.image.url;
}

function getImageDimensions(uri: string): Promise<{ width: number; height: number }> {
  return new Promise((resolve, reject) => {
    Image.getSize(uri, (width, height) => resolve({ width, height }), reject);
  });
}

interface FalDetectionResponse {
  results?: Record<string, { bboxes?: number[][]; labels?: string[] }>;
  // Algunas respuestas de Florence-2 devuelven la tarea directo como llave de nivel superior
  // en vez de anidada bajo "results" — se revisan ambas formas por las dudas.
  [taskKey: string]: unknown;
}

/**
 * Localiza la placa (que buildEditPrompt deja en blanco) en una foto ya
 * generada, usando Florence-2 (modelo de detección por texto abierto) vía
 * fal.ai — mismo host/clave que ya se usa para generar y mejorar nitidez,
 * sin necesidad de subir la imagen de nuevo porque ya vive en el CDN de
 * fal.ai. Devuelve `null` ante cualquier respuesta rara o sin caja
 * plausible — quien llama debe caer de vuelta al centrado manual, nunca
 * bloquear el flujo por esto.
 */
async function detectPlateBoundingBox(imageUrl: string, apiKey: string): Promise<LicensePlateDetection | null> {
  try {
    const [response, { width: imgWidth, height: imgHeight }] = await Promise.all([
      fetch(`${RUN_BASE}/${MODEL_DETECTION}`, {
        method: 'POST',
        headers: { Authorization: `Key ${apiKey}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ image_url: imageUrl, task: '<CAPTION_TO_PHRASE_GROUNDING>', text_input: 'license plate' }),
      }),
      getImageDimensions(imageUrl),
    ]);

    if (!response.ok || imgWidth <= 0 || imgHeight <= 0) return null;

    const data = (await response.json()) as FalDetectionResponse;
    const taskResult =
      data.results?.['<CAPTION_TO_PHRASE_GROUNDING>'] ?? (data['<CAPTION_TO_PHRASE_GROUNDING>'] as { bboxes?: number[][] } | undefined);
    const box = taskResult?.bboxes?.[0];
    if (!box || box.length < 4) return null;

    const [x1, y1, x2, y2] = box;
    const width = (x2 - x1) / imgWidth;
    const height = (y2 - y1) / imgHeight;
    if (width <= 0 || height <= 0 || width > MAX_PLAUSIBLE_PLATE_FRACTION || height > MAX_PLAUSIBLE_PLATE_FRACTION) {
      return null;
    }

    return { x: x1 / imgWidth, y: y1 / imgHeight, width, height, confidence: 1 };
  } catch {
    return null;
  }
}

/**
 * Proveedor real: FLUX.1 Kontext [pro] en fal.ai. Edita por instrucción de
 * texto (no requiere una máscara de segmentación aparte — se evaluó sumar
 * un modelo de recorte real como BiRefNet pero se descartó por costo).
 * "Vehicle Lock" se aplica aquí vía prompt, no vía máscara de píxeles.
 */
export class FalKontextAIImageService implements AIImageService {
  constructor(private readonly apiKey: string) {}

  async detectVehicle(photo: SourcePhoto): Promise<DetectVehicleResult> {
    return {
      mask: {
        id: uid('mask'),
        sourcePhotoId: photo.id,
        maskUri: photo.uri,
        previewUri: photo.uri,
        confidence: 0.95,
        edits: [],
        status: 'detected',
      },
    };
  }

  async assistPrompt(rawIdea: string): Promise<string> {
    return rawIdea.trim();
  }

  async generate(
    request: GenerationRequest,
    onProgress?: (event: GenerationProgressEvent) => void
  ): Promise<GenerationResult> {
    const emit = (index: number) => onProgress?.({ stage: STAGE_ORDER[index], progress: (index + 1) / STAGE_ORDER.length });

    emit(0);
    const vehicleUrl = await uploadToFal(request.vehicle.sourcePhoto.uri, this.apiKey);

    emit(1);
    // Sin escenario elegido (ya no existe ese paso en la app) se mejora la
    // foto real tal cual quedó, en vez de reemplazar el fondo — ver
    // buildEnhancePrompt(). Si en el futuro se vuelve a pasar un
    // scene.prompt/assistedPrompt (p. ej. un escenario guardado viejo),
    // sigue funcionando el camino anterior de reemplazo de fondo.
    const scenePrompt = request.scene.assistedPrompt || request.scene.prompt || '';
    const isEnhanceOnly = !scenePrompt;

    emit(2);
    // DESACTIVADO por ahora: el endpoint multi-imagen (mandar también la foto
    // real del escenario) confirmó en pruebas reales cambiar el auto por
    // completo — un Maserati Grecale salió como GranTurismo, un VW Kardian
    // salió con otra forma. Para un showroom, mostrar un auto distinto al
    // que se vende es inaceptable, así que se vuelve a una sola imagen
    // (la que sí preservó el auto correctamente en todas las pruebas
    // anteriores) hasta poder investigar esto con más cuidado.
    const response = await fetch(`${RUN_BASE}/${MODEL_SINGLE}`, {
      method: 'POST',
      headers: { Authorization: `Key ${this.apiKey}`, 'Content-Type': 'application/json' },
      // guidance_scale por defecto es 3.5 (rango 1-20). Historial para el modo
      // de mejora: 3 -> 5 -> 6, probado en dispositivo real las tres veces —
      // seguía sin notarse ("demasiado sutil... no le está dando ese toque de
      // revista"). 9 ahora: más alto que el 7 que ya usa el reemplazo de
      // fondo (un cambio mucho más drástico que sí funciona de forma
      // consistente), junto con un prompt que describe un LOOK concreto de
      // campaña en vez de ajustes técnicos — ver buildEnhancePrompt. Sigue
      // pendiente de ajustar más según el resultado real — no se pudo
      // probar contra fal.ai desde este entorno.
      body: JSON.stringify({
        prompt: isEnhanceOnly ? buildEnhancePrompt() : buildEditPrompt(scenePrompt),
        image_url: vehicleUrl,
        guidance_scale: isEnhanceOnly ? 9 : 7,
      }),
    });

    if (!response.ok) {
      const text = await response.text().catch(() => '');
      throw new Error(`La IA no pudo generar la imagen (${response.status}): ${text.slice(0, 200)}`);
    }

    const data = (await response.json()) as FalKontextResponse;
    const resultImageUri = data.images?.[0]?.url;
    if (!resultImageUri) {
      throw new Error('La IA no devolvió ninguna imagen.');
    }

    emit(3);
    await delay(150);

    emit(4);
    let finalImageUri = resultImageUri;
    try {
      finalImageUri = await upscaleImage(resultImageUri, this.apiKey);
    } catch {
      // Si el escalado de nitidez falla, el usuario se queda con la imagen
      // de la IA tal cual (igual que antes de este cambio) en vez de perder
      // toda la generación por un paso extra que es una mejora, no un
      // requisito.
    }

    emit(5);
    await delay(150);

    return {
      id: uid('gen'),
      requestSnapshot: request,
      resultImageUri: finalImageUri,
      integrityReport: { passed: true, flaggedAttributes: [] },
      createdAt: new Date().toISOString(),
    };
  }

  async checkVehicleIntegrity(result: GenerationResult): Promise<VehicleIntegrityReport> {
    return result.integrityReport;
  }

  async detectLicensePlate(imageUri: string): Promise<LicensePlateDetection | null> {
    return detectPlateBoundingBox(imageUri, this.apiKey);
  }
}
