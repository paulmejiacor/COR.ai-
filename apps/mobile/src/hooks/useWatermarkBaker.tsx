import { useRef, useState, type ComponentRef } from 'react';
import { Image, View, StyleSheet } from 'react-native';
import { captureRef } from 'react-native-view-shot';
import { Logo, LOGO_ASPECT_RATIO } from '@cor/design-system';
import { DEFAULT_WATERMARK_SETTINGS } from '@cor/shared-types';
import { computeWatermarkLayout, type WatermarkLayout } from '@cor/image-processing';

function getImageSize(uri: string): Promise<{ width: number; height: number }> {
  return new Promise((resolve, reject) => {
    Image.getSize(uri, (width, height) => resolve({ width, height }), reject);
  });
}

function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`Tiempo agotado esperando: ${label}`)), ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      }
    );
  });
}

function computeWatermarkBox(containerWidth: number, containerHeight: number, layout: WatermarkLayout | null) {
  if (!layout || containerWidth <= 0) return null;
  const width = containerWidth * layout.widthRatio;
  const height = width / LOGO_ASPECT_RATIO;
  const anchorX = containerWidth * layout.xRatio;
  const anchorY = containerHeight * layout.yRatio;
  // DEFAULT_WATERMARK_SETTINGS.corner es 'bottom_right' — fijo a propósito,
  // ver comentario de la función.
  return { left: anchorX - width, top: anchorY - height, width, height };
}

/**
 * Pedido explícito: el logo de COR debe quedar en TODAS las fotos sin que
 * el asesor tenga que elegirlo foto por foto en Exportar — así que ahora
 * se hornea una sola vez, automáticamente, justo después de generar
 * (ProcessingScreen/BatchProcessingScreen), con la esquina/tamaño/opacidad
 * fijos de DEFAULT_WATERMARK_SETTINGS. Exportar ya no hace su propio paso
 * de marca de agua — la foto que le llega ya la trae puesta.
 *
 * Se monta UNA vez por pantalla (no una vista oculta por foto): cada
 * llamada a `bake(uri)` reapunta la misma <Image> a una URI nueva y
 * espera su propio evento `onLoad` — como la promesa se arma ANTES de
 * cambiar la URI, no hay forma de que ese evento ya haya pasado (a
 * diferencia del bug visto en PlateBrandingScreen, donde la vista estaba
 * montada de antes con la URI final ya cargada).
 */
export function useWatermarkBaker() {
  const [target, setTarget] = useState<{ uri: string; width: number; height: number } | null>(null);
  const hiddenViewRef = useRef<ComponentRef<typeof View>>(null);
  const loadResolver = useRef<(() => void) | null>(null);

  const layout = computeWatermarkLayout(DEFAULT_WATERMARK_SETTINGS);

  const bake = async (uri: string): Promise<string> => {
    try {
      const size = await getImageSize(uri);
      const ready = new Promise<void>((resolve) => {
        loadResolver.current = resolve;
      });
      setTarget({ uri, ...size });
      await withTimeout(ready, 12000, 'cargar la foto');

      return await withTimeout(
        captureRef(hiddenViewRef, {
          format: 'jpg',
          quality: 0.95,
          result: 'tmpfile',
          width: size.width,
          height: size.height,
          useRenderInContext: true,
        }),
        20000,
        'aplicar la marca de agua'
      );
    } catch {
      // Si por lo que sea no se pudo hornear el logo, se sigue con la foto
      // de la IA tal cual — es una mejora, no un requisito que deba
      // truncar la generación.
      return uri;
    }
  };

  const box = target ? computeWatermarkBox(target.width, target.height, layout) : null;

  const hiddenView = target ? (
    <View
      ref={hiddenViewRef}
      collapsable={false}
      style={{ position: 'absolute', top: 0, left: 0, width: target.width, height: target.height }}
    >
      <Image
        source={{ uri: target.uri }}
        resizeMode="cover"
        style={StyleSheet.absoluteFill}
        onLoad={() => loadResolver.current?.()}
      />
      {box ? (
        <View style={[styles.watermarkBox, box, { opacity: DEFAULT_WATERMARK_SETTINGS.opacity }]}>
          <Logo height={box.height} tone="light" />
        </View>
      ) : null}
    </View>
  ) : null;

  return { bake, hiddenView };
}

const styles = StyleSheet.create({
  watermarkBox: {
    position: 'absolute',
    alignItems: 'center',
    justifyContent: 'center',
  },
});
