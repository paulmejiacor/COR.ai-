import { DEFAULT_COMPOSITION_SETTINGS } from '@cor/shared-types';
import type { BatchPhoto, BatchProcessingParams, ProcessingParams } from '../navigation/types';

// Tipo mínimo a propósito, en vez de NativeStackNavigationProp<RootStackParamList>
// completo: el prop de navegación de cada pantalla que llama a esta función
// llega tipado con SU PROPIA ruta ("Camera", "NewCreation", ...) como
// genérico de react-navigation, cuyas firmas de `navigate`/`replace`
// (tuplas condicionales según si esa ruta admite parámetros opcionales)
// resultan incompatibles entre sí pantalla a pantalla — cualquier prop de
// navegación real sigue cumpliendo esta forma reducida (son funciones más
// generales que esta), que es lo único que esta función necesita.
interface Nav {
  navigate(route: 'Processing', params: ProcessingParams): void;
  navigate(route: 'BatchProcessing', params: BatchProcessingParams): void;
  replace(route: 'Processing', params: ProcessingParams): void;
  replace(route: 'BatchProcessing', params: BatchProcessingParams): void;
}

interface FirstPhoto {
  uri: string;
  width: number;
  height: number;
  source: 'camera' | 'gallery';
  angle?: string;
}

/**
 * Punto único desde donde Cámara y Nueva creación arrancan el
 * procesamiento — ya no pasa por "Selección de escenario": el pedido
 * cambió de "generar un fondo nuevo" a "mejorar la foto real tal cual
 * quedó" (mismo lugar, mismo auto), así que no hace falta elegir nada
 * antes de procesar.
 */
export function startProcessing(navigation: Nav, first: FirstPhoto, rest: BatchPhoto[] = [], opts: { replace?: boolean } = {}) {
  if (rest.length > 0) {
    const params = { photos: [{ uri: first.uri, width: first.width, height: first.height }, ...rest] };
    if (opts.replace) navigation.replace('BatchProcessing', params);
    else navigation.navigate('BatchProcessing', params);
    return;
  }

  const params = {
    photoUri: first.uri,
    photoWidth: first.width,
    photoHeight: first.height,
    source: first.source,
    angle: first.angle,
    composition: DEFAULT_COMPOSITION_SETTINGS,
  };
  if (opts.replace) navigation.replace('Processing', params);
  else navigation.navigate('Processing', params);
}
