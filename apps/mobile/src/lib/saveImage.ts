import { Platform } from 'react-native';
import * as MediaLibrary from 'expo-media-library/legacy';
import * as FileSystem from 'expo-file-system/legacy';
import * as Sharing from 'expo-sharing';

export type SaveImageResult = { method: 'library' | 'folder' | 'share' } | { method: 'unavailable' };

/**
 * Guarda una imagen local en el dispositivo probando, en orden, 3 vías —
 * extraído de ExportScreen (handleDownloadExported) para reutilizarlo
 * también en la descarga de lote (BatchResultScreen):
 *
 * 1. Galería (MediaLibrary) — la vía normal, pero Expo Go ya no recibe
 *    acceso completo en Android (política de Google Play) y puede fallar
 *    aquí sin que el permiso en sí esté denegado.
 * 2. Carpeta elegida por el usuario (Android, Storage Access Framework) —
 *    guarda un archivo real aunque la galería no esté disponible.
 * 3. Compartir (Sharing) — último recurso en cualquier plataforma.
 *
 * No muestra alertas — quien llama decide cómo avisar (una sola imagen vs.
 * un resumen al final de un lote).
 */
export async function saveImageToDevice(uri: string, filenamePrefix = 'COR'): Promise<SaveImageResult> {
  try {
    const { status } = await MediaLibrary.requestPermissionsAsync();
    if (status === 'granted') {
      await MediaLibrary.saveToLibraryAsync(uri);
      return { method: 'library' };
    }
  } catch {
    // Sigue al siguiente método.
  }

  if (Platform.OS === 'android') {
    try {
      const permissions = await FileSystem.StorageAccessFramework.requestDirectoryPermissionsAsync();
      if (permissions.granted) {
        const ext = uri.split('.').pop()?.toLowerCase() ?? 'jpg';
        const mimeType = ext === 'png' ? 'image/png' : ext === 'webp' ? 'image/webp' : 'image/jpeg';
        const destUri = await FileSystem.StorageAccessFramework.createFileAsync(
          permissions.directoryUri,
          `${filenamePrefix}_${Date.now()}`,
          mimeType
        );
        const base64 = await FileSystem.readAsStringAsync(uri, { encoding: 'base64' });
        await FileSystem.writeAsStringAsync(destUri, base64, { encoding: 'base64' });
        return { method: 'folder' };
      }
    } catch {
      // Sigue al respaldo de compartir si el picker de carpeta falla o se cancela.
    }
  }

  const available = await Sharing.isAvailableAsync();
  if (!available) {
    return { method: 'unavailable' };
  }
  await Sharing.shareAsync(uri);
  return { method: 'share' };
}
