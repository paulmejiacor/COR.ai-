import { useEffect, useRef, useState, type ComponentRef } from 'react';
import {
  Alert,
  Image,
  PanResponder,
  ScrollView,
  View,
  StyleSheet,
  type GestureResponderEvent,
  type LayoutChangeEvent,
} from 'react-native';
import { captureRef } from 'react-native-view-shot';
import type { NativeStackScreenProps } from '@react-navigation/native-stack';
import { Screen, Header, Text, SectionLabel, Button, Slider, Logo, useTheme } from '@cor/design-system';
import { resolveAIImageService } from '../lib/aiService';
import type { RootStackParamList } from '../navigation/types';

type Props = NativeStackScreenProps<RootStackParamList, 'PlateBranding'>;

const SCALE_MIN = 0.3;
const SCALE_MAX = 3;

function distanceBetween(touches: ReadonlyArray<{ pageX: number; pageY: number }>) {
  const [a, b] = touches;
  return Math.hypot(a.pageX - b.pageX, a.pageY - b.pageY);
}

function clamp(v: number, min: number, max: number) {
  return Math.min(max, Math.max(min, v));
}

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

const LOGO_BASE_HEIGHT = 40;

/**
 * La IA deja la placa como un rectángulo blanco liso (más consistente que
 * pedirle que dibuje texto/logos exactos — ver FalKontextAIImageService).
 * Aquí el usuario coloca el logo REAL de COR sobre esa placa a mano —
 * arrastrar/pellizcar igual que en el (extinto) editor de composición, más
 * un control de rotación — y se hornea a la resolución real de la imagen,
 * nunca a un lienzo más grande (la lección del recorte de Exportar).
 */
export function PlateBrandingScreen({ route, navigation }: Props) {
  const params = route.params;
  const { resultImageUri } = params;
  const theme = useTheme();

  const [realSize, setRealSize] = useState<{ width: number; height: number } | null>(null);
  const [preview, setPreview] = useState({ width: 0, height: 0 });
  const [offset, setOffset] = useState({ x: 0, y: 0 });
  const [scale, setScale] = useState(1);
  const [rotation, setRotation] = useState(0);
  const [saving, setSaving] = useState(false);
  const [autoDetect, setAutoDetect] = useState<'detecting' | 'found' | 'not_found'>('detecting');
  const autoDetectRanRef = useRef(false);

  const hiddenViewRef = useRef<ComponentRef<typeof View>>(null);
  const baseImageLoadResolver = useRef<(() => void) | null>(null);

  useEffect(() => {
    let cancelled = false;
    getImageSize(resultImageUri).then(
      (size) => {
        if (!cancelled) setRealSize(size);
      },
      () => {
        if (!cancelled) setRealSize({ width: params.photoWidth, height: params.photoHeight });
      }
    );
    return () => {
      cancelled = true;
    };
  }, [resultImageUri, params.photoWidth, params.photoHeight]);

  // Intenta ubicar la placa sola (vía detección por IA en FalKontextAIImageService)
  // para no obligar al usuario a arrastrar el logo a mano cada vez — si no la
  // encuentra (o el proveedor es el mock), se queda el centrado manual de
  // siempre, sin bloquear nada. Solo corre una vez, cuando ya se conoce el
  // tamaño real de la vista previa (necesario para convertir la caja
  // normalizada de la detección a coordenadas de pantalla).
  useEffect(() => {
    if (autoDetectRanRef.current || preview.width <= 0 || preview.height <= 0) return;
    autoDetectRanRef.current = true;

    resolveAIImageService()
      .detectLicensePlate(resultImageUri)
      .then((detection) => {
        if (!detection) {
          setAutoDetect('not_found');
          return;
        }
        const plateWidthPx = detection.width * preview.width;
        const plateHeightPx = detection.height * preview.height;
        const plateCenterX = detection.x * preview.width + plateWidthPx / 2;
        const plateCenterY = detection.y * preview.height + plateHeightPx / 2;

        const logoAspect = 759 / 264;
        const scaleToFitWidth = plateWidthPx / (LOGO_BASE_HEIGHT * logoAspect);
        const scaleToFitHeight = plateHeightPx / LOGO_BASE_HEIGHT;
        // 0.92 para quedar un poco adentro del borde detectado en vez de justo al límite.
        const fittedScale = clamp(Math.min(scaleToFitWidth, scaleToFitHeight) * 0.92, SCALE_MIN, SCALE_MAX);

        setScale(fittedScale);
        setOffset({ x: plateCenterX - preview.width / 2, y: plateCenterY - preview.height / 2 });
        setAutoDetect('found');
      })
      .catch(() => setAutoDetect('not_found'));
  }, [resultImageUri, preview.width, preview.height]);

  const offsetRef = useRef(offset);
  useEffect(() => {
    offsetRef.current = offset;
  }, [offset]);
  const scaleRef = useRef(scale);
  useEffect(() => {
    scaleRef.current = scale;
  }, [scale]);

  const gestureRef = useRef<{
    mode: 'none' | 'pan' | 'pinch';
    startTouchX: number;
    startTouchY: number;
    startOffsetX: number;
    startOffsetY: number;
    startDistance: number;
    startScale: number;
  }>({ mode: 'none', startTouchX: 0, startTouchY: 0, startOffsetX: 0, startOffsetY: 0, startDistance: 0, startScale: 1 });

  const panResponder = useRef(
    PanResponder.create({
      onStartShouldSetPanResponder: () => true,
      onStartShouldSetPanResponderCapture: () => true,
      onMoveShouldSetPanResponder: () => true,
      onMoveShouldSetPanResponderCapture: () => true,
      onPanResponderTerminationRequest: () => false,
      onPanResponderGrant: (evt: GestureResponderEvent) => {
        const touches = evt.nativeEvent.touches;
        if (touches.length >= 2) {
          gestureRef.current = {
            mode: 'pinch',
            startTouchX: 0,
            startTouchY: 0,
            startOffsetX: 0,
            startOffsetY: 0,
            startDistance: distanceBetween(touches),
            startScale: scaleRef.current,
          };
        } else {
          gestureRef.current = {
            mode: 'pan',
            startTouchX: touches[0].pageX,
            startTouchY: touches[0].pageY,
            startOffsetX: offsetRef.current.x,
            startOffsetY: offsetRef.current.y,
            startDistance: 0,
            startScale: 1,
          };
        }
      },
      onPanResponderMove: (evt: GestureResponderEvent) => {
        const touches = evt.nativeEvent.touches;
        const gesture = gestureRef.current;

        if (touches.length >= 2) {
          if (gesture.mode !== 'pinch') {
            gestureRef.current = { ...gesture, mode: 'pinch', startDistance: distanceBetween(touches), startScale: scaleRef.current };
            return;
          }
          const newScale = clamp(
            (gesture.startDistance > 0 ? distanceBetween(touches) / gesture.startDistance : 1) * gesture.startScale,
            SCALE_MIN,
            SCALE_MAX
          );
          setScale(newScale);
        } else if (touches.length === 1) {
          if (gesture.mode !== 'pan') {
            gestureRef.current = {
              ...gesture,
              mode: 'pan',
              startTouchX: touches[0].pageX,
              startTouchY: touches[0].pageY,
              startOffsetX: offsetRef.current.x,
              startOffsetY: offsetRef.current.y,
            };
            return;
          }
          const dx = touches[0].pageX - gesture.startTouchX;
          const dy = touches[0].pageY - gesture.startTouchY;
          setOffset({ x: gesture.startOffsetX + dx, y: gesture.startOffsetY + dy });
        }
      },
      onPanResponderRelease: () => {
        gestureRef.current.mode = 'none';
      },
    })
  ).current;

  const onPreviewLayout = (e: LayoutChangeEvent) => {
    const { width, height } = e.nativeEvent.layout;
    setPreview({ width, height });
  };

  const logoWidth = LOGO_BASE_HEIGHT * scale * (759 / 264);
  const logoHeight = LOGO_BASE_HEIGHT * scale;

  const handleSave = async () => {
    if (!realSize) return;
    setSaving(true);
    try {
      const baseReady = new Promise<void>((resolve) => {
        baseImageLoadResolver.current = resolve;
      });
      // Mismo motivo que en ExportScreen: desde el escalado de nitidez por IA
      // tras generar, la foto real es ~2x más grande que antes, y hornear el
      // logo a esa resolución puede tardar más que el límite viejo de 8s.
      await withTimeout(baseReady, 12000, 'cargar la foto');

      const rawUri = await withTimeout(
        // useRenderInContext: mismo motivo que en ExportScreen — evita el
        // fallo nativo de iOS "The view cannot be captured" del método por
        // defecto (drawViewHierarchyInRect) visto en una demo real.
        captureRef(hiddenViewRef, {
          format: 'png',
          quality: 1,
          result: 'tmpfile',
          width: realSize.width,
          height: realSize.height,
          useRenderInContext: true,
        }),
        20000,
        'aplicar el logo en la placa'
      );

      navigation.replace('Result', { ...params, resultImageUri: rawUri });
    } catch (error) {
      Alert.alert('No se pudo aplicar el logo', String(error));
    } finally {
      setSaving(false);
    }
  };

  const aspectRatio = realSize ? realSize.width / realSize.height : params.photoWidth / params.photoHeight;

  // La vista oculta de horneado se dibuja directamente al tamaño REAL de la
  // foto (no al tamaño chico de la vista previa en pantalla) — así
  // captureRef() no tiene que escalar hacia arriba un contenido ya
  // renderizado en baja resolución, que era justo lo que producía el
  // "se pixela al agrandar" reportado. La posición/tamaño del logo, elegidos
  // con los controles sobre la vista previa pequeña, se escalan por este
  // mismo factor para que coincidan en la versión grande.
  const captureScale = realSize && preview.width > 0 ? realSize.width / preview.width : 1;

  return (
    <Screen padded={false}>
      {/* Vista de captura oculta — dibujada al tamaño REAL de la foto (no al
          tamaño chico de la vista previa) para que captureRef() no tenga que
          escalar hacia arriba un render ya hecho en baja resolución. Se
          ancla en top:0/left:0 (dentro del área visible) para que Android no
          la deje en blanco por estar fuera de pantalla — puede exceder el
          borde inferior/derecho, eso no afecta la captura. */}
      {realSize ? (
        <View ref={hiddenViewRef} collapsable={false} style={{ position: 'absolute', top: 0, left: 0, width: realSize.width, height: realSize.height }}>
          <Image
            source={{ uri: resultImageUri }}
            resizeMode="cover"
            style={StyleSheet.absoluteFill}
            onLoad={() => baseImageLoadResolver.current?.()}
          />
          {preview.width > 0 ? (
            <View
              collapsable={false}
              style={{
                position: 'absolute',
                width: logoWidth * captureScale,
                height: logoHeight * captureScale,
                left: realSize.width / 2 - (logoWidth * captureScale) / 2 + offset.x * captureScale,
                top: realSize.height / 2 - (logoHeight * captureScale) / 2 + offset.y * captureScale,
                transform: [{ rotate: `${rotation}deg` }],
                backgroundColor: '#FFFFFF',
                alignItems: 'center',
                justifyContent: 'center',
              }}
            >
              <Logo tone="dark" height={logoHeight * captureScale * 0.7} />
            </View>
          ) : null}
        </View>
      ) : null}

      <View style={{ paddingHorizontal: theme.spacing.xl }}>
        <Header title="Logo en la placa" onBack={() => navigation.goBack()} />
      </View>

      <ScrollView contentContainerStyle={{ paddingHorizontal: theme.spacing.xl, paddingBottom: theme.spacing.xl }}>
        <SectionLabel>Marca COR</SectionLabel>
        <Text variant="title" style={{ marginTop: theme.spacing.md }}>
          Coloca el logo sobre la placa
        </Text>
        <Text variant="bodySmall" color="secondary" style={{ marginTop: theme.spacing.xs, marginBottom: theme.spacing.xs }}>
          Arrastra el logo con un dedo para moverlo, y usa los controles de abajo para ajustar su tamaño y rotación hasta
          que quede alineado con la placa.
        </Text>
        <Text
          variant="bodySmall"
          style={{
            marginBottom: theme.spacing.lg,
            color: autoDetect === 'found' ? theme.colors.accent : theme.colors.textSecondary,
          }}
        >
          {autoDetect === 'detecting'
            ? '● Buscando la placa automáticamente…'
            : autoDetect === 'found'
              ? '● Placa detectada — ajusta si hace falta.'
              : '● No se detectó sola esta vez, colócala a mano.'}
        </Text>

        <View
          onLayout={onPreviewLayout}
          style={[styles.preview, { aspectRatio, borderRadius: theme.radii.lg, backgroundColor: theme.colors.surface, borderColor: theme.colors.border }]}
        >
          <Image source={{ uri: resultImageUri }} resizeMode="cover" style={StyleSheet.absoluteFill} />
          {preview.width > 0 ? (
            <View
              {...panResponder.panHandlers}
              style={{
                position: 'absolute',
                width: logoWidth,
                height: logoHeight,
                left: preview.width / 2 - logoWidth / 2 + offset.x,
                top: preview.height / 2 - logoHeight / 2 + offset.y,
                transform: [{ rotate: `${rotation}deg` }],
                backgroundColor: 'rgba(255,255,255,0.94)',
                alignItems: 'center',
                justifyContent: 'center',
                borderRadius: 3,
              }}
            >
              <Logo tone="dark" height={logoHeight * 0.7} />
            </View>
          ) : null}
        </View>

        <View style={{ marginTop: theme.spacing.xl }}>
          <View style={styles.sliderHeader}>
            <Text variant="label" color="secondary" uppercase>
              Tamaño
            </Text>
            <Text variant="bodySmall" color="secondary">
              {scale.toFixed(2)}x
            </Text>
          </View>
          <View style={{ marginTop: theme.spacing.xs }}>
            <Slider value={scale} min={SCALE_MIN} max={SCALE_MAX} onChange={setScale} />
          </View>
        </View>

        <View style={{ marginTop: theme.spacing.lg }}>
          <View style={styles.sliderHeader}>
            <Text variant="label" color="secondary" uppercase>
              Rotación
            </Text>
            <Text variant="bodySmall" color="secondary">
              {rotation.toFixed(0)}°
            </Text>
          </View>
          <View style={{ marginTop: theme.spacing.xs }}>
            <Slider value={rotation} min={-45} max={45} onChange={setRotation} />
          </View>
        </View>

        <View style={{ marginTop: theme.spacing.xxl }}>
          <Button label={saving ? 'APLICANDO…' : 'GUARDAR LOGO'} fullWidth onPress={handleSave} disabled={saving || !realSize} />
        </View>
      </ScrollView>
    </Screen>
  );
}

const styles = StyleSheet.create({
  preview: {
    width: '100%',
    overflow: 'hidden',
    borderWidth: StyleSheet.hairlineWidth,
  },
  sliderHeader: {
    flexDirection: 'row',
    justifyContent: 'space-between',
  },
});
