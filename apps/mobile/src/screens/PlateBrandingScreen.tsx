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
import { Screen, Header, Text, SectionLabel, Button, Slider, SegmentedControl, Logo, useTheme } from '@cor/design-system';
import { resolveAIImageService } from '../lib/aiService';
import type { RootStackParamList } from '../navigation/types';

type Props = NativeStackScreenProps<RootStackParamList, 'PlateBranding'>;

const SCALE_MIN = 0.3;
const SCALE_MAX = 3;
const LOGO_ASPECT = 759 / 264;
const LOGO_BASE_HEIGHT = 40;

type LogoKey = 'plate' | 'wall';

interface LogoTransform {
  offset: { x: number; y: number };
  scale: number;
  rotation: number;
}

const LOGO_TABS: { value: LogoKey; label: string }[] = [
  { value: 'plate', label: 'Placa' },
  { value: 'wall', label: 'Pared' },
];

function defaultTransform(initialOffsetY: number): LogoTransform {
  return { offset: { x: 0, y: initialOffsetY }, scale: 1, rotation: 0 };
}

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

/**
 * La IA deja la placa como un rectángulo blanco liso (más consistente que
 * pedirle que dibuje texto/logos exactos — ver FalKontextAIImageService) y
 * no puede dibujar el logo real de COR en la pared del fondo tampoco. Esta
 * pantalla deja colocar el logo real a mano en DOS lugares independientes
 * —placa y pared—, cada uno con su propio arrastre/pellizco/rotación, y
 * los hornea juntos a la resolución real de la imagen (nunca a un lienzo
 * más grande — la lección del recorte de Exportar).
 */
export function PlateBrandingScreen({ route, navigation }: Props) {
  const params = route.params;
  const { resultImageUri } = params;
  const theme = useTheme();

  const [realSize, setRealSize] = useState<{ width: number; height: number } | null>(null);
  const [preview, setPreview] = useState({ width: 0, height: 0 });
  const [logos, setLogos] = useState<Record<LogoKey, LogoTransform>>({
    plate: defaultTransform(0),
    // Arranca más arriba que la placa (hacia el fondo) para no superponerse
    // con ella de entrada — el usuario la reubica igual a su gusto.
    wall: defaultTransform(-70),
  });
  const [activeLogo, setActiveLogo] = useState<LogoKey>('plate');
  const [saving, setSaving] = useState(false);
  const [autoDetect, setAutoDetect] = useState<'detecting' | 'found' | 'not_found'>('detecting');
  const autoDetectRanRef = useRef(false);

  const hiddenViewRef = useRef<ComponentRef<typeof View>>(null);
  const baseImageLoadResolver = useRef<(() => void) | null>(null);
  // La <Image> de la vista oculta se monta en cuanto se conoce `realSize` —
  // mucho antes de que el usuario toque GUARDAR LOGOS (todavía está
  // acomodando los logos) — así que su onLoad casi siempre ya disparó para
  // cuando handleSave() arma la promesa que lo espera. Sin este flag,
  // handleSave queda esperando un evento que ya pasó y siempre agota el
  // tiempo — justo el "Tiempo agotado esperando: cargar la foto" visto en
  // un dispositivo real.
  const baseImageLoadedRef = useRef(false);

  const updateLogo = (key: LogoKey, patch: Partial<LogoTransform>) => {
    setLogos((prev) => ({ ...prev, [key]: { ...prev[key], ...patch } }));
  };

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
  // tamaño real de la vista previa. No existe (todavía) un equivalente para
  // la pared — esa posición siempre es manual.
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

        const scaleToFitWidth = plateWidthPx / (LOGO_BASE_HEIGHT * LOGO_ASPECT);
        const scaleToFitHeight = plateHeightPx / LOGO_BASE_HEIGHT;
        // 0.92 para quedar un poco adentro del borde detectado en vez de justo al límite.
        const fittedScale = clamp(Math.min(scaleToFitWidth, scaleToFitHeight) * 0.92, SCALE_MIN, SCALE_MAX);

        updateLogo('plate', {
          scale: fittedScale,
          offset: { x: plateCenterX - preview.width / 2, y: plateCenterY - preview.height / 2 },
        });
        setAutoDetect('found');
      })
      .catch(() => setAutoDetect('not_found'));
  }, [resultImageUri, preview.width, preview.height]);

  const logosRef = useRef(logos);
  useEffect(() => {
    logosRef.current = logos;
  }, [logos]);
  const activeLogoRef = useRef(activeLogo);
  useEffect(() => {
    activeLogoRef.current = activeLogo;
  }, [activeLogo]);

  const gestureRef = useRef<{
    mode: 'none' | 'pan' | 'pinch';
    startTouchX: number;
    startTouchY: number;
    startOffsetX: number;
    startOffsetY: number;
    startDistance: number;
    startScale: number;
  }>({ mode: 'none', startTouchX: 0, startTouchY: 0, startOffsetX: 0, startOffsetY: 0, startDistance: 0, startScale: 1 });

  // Un solo PanResponder controla el logo activo (el que elige la pestaña
  // Placa/Pared) — lee/escribe en logosRef/activeLogoRef en vez de un
  // offset/scale fijo, para no duplicar toda esta máquina de gestos dos veces.
  const panResponder = useRef(
    PanResponder.create({
      onStartShouldSetPanResponder: () => true,
      onStartShouldSetPanResponderCapture: () => true,
      onMoveShouldSetPanResponder: () => true,
      onMoveShouldSetPanResponderCapture: () => true,
      onPanResponderTerminationRequest: () => false,
      onPanResponderGrant: (evt: GestureResponderEvent) => {
        const touches = evt.nativeEvent.touches;
        const current = logosRef.current[activeLogoRef.current];
        if (touches.length >= 2) {
          gestureRef.current = {
            mode: 'pinch',
            startTouchX: 0,
            startTouchY: 0,
            startOffsetX: 0,
            startOffsetY: 0,
            startDistance: distanceBetween(touches),
            startScale: current.scale,
          };
        } else {
          gestureRef.current = {
            mode: 'pan',
            startTouchX: touches[0].pageX,
            startTouchY: touches[0].pageY,
            startOffsetX: current.offset.x,
            startOffsetY: current.offset.y,
            startDistance: 0,
            startScale: 1,
          };
        }
      },
      onPanResponderMove: (evt: GestureResponderEvent) => {
        const touches = evt.nativeEvent.touches;
        const gesture = gestureRef.current;
        const key = activeLogoRef.current;

        if (touches.length >= 2) {
          if (gesture.mode !== 'pinch') {
            gestureRef.current = { ...gesture, mode: 'pinch', startDistance: distanceBetween(touches), startScale: logosRef.current[key].scale };
            return;
          }
          const newScale = clamp(
            (gesture.startDistance > 0 ? distanceBetween(touches) / gesture.startDistance : 1) * gesture.startScale,
            SCALE_MIN,
            SCALE_MAX
          );
          updateLogo(key, { scale: newScale });
        } else if (touches.length === 1) {
          if (gesture.mode !== 'pan') {
            gestureRef.current = {
              ...gesture,
              mode: 'pan',
              startTouchX: touches[0].pageX,
              startTouchY: touches[0].pageY,
              startOffsetX: logosRef.current[key].offset.x,
              startOffsetY: logosRef.current[key].offset.y,
            };
            return;
          }
          const dx = touches[0].pageX - gesture.startTouchX;
          const dy = touches[0].pageY - gesture.startTouchY;
          updateLogo(key, { offset: { x: gesture.startOffsetX + dx, y: gesture.startOffsetY + dy } });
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

  const handleSave = async () => {
    if (!realSize) return;
    setSaving(true);
    try {
      // Si onLoad ya disparó (lo normal: la foto lleva rato visible mientras
      // se acomodan los logos), resolver de una vez — crear una promesa que
      // espera un evento que ya pasó jamás se cumpliría.
      const baseReady = baseImageLoadedRef.current
        ? Promise.resolve()
        : new Promise<void>((resolve) => {
            baseImageLoadResolver.current = resolve;
          });
      // Mismo motivo que en ExportScreen: desde el escalado de nitidez por IA
      // tras generar, la foto real es ~2x más grande que antes, y hornear los
      // logos a esa resolución puede tardar más que el límite viejo de 8s.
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
        'aplicar el logo'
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
  // foto (no al tamaño chico de la vista previa) — así captureRef() no tiene
  // que escalar hacia arriba un contenido ya renderizado en baja resolución,
  // que era justo lo que producía el "se pixela al agrandar" reportado. La
  // posición/tamaño de cada logo, elegidos sobre la vista previa pequeña, se
  // escalan por este mismo factor para que coincidan en la versión grande.
  const captureScale = realSize && preview.width > 0 ? realSize.width / preview.width : 1;

  const renderLogoOverlay = (key: LogoKey, opts: { surface: 'preview' | 'capture' }) => {
    const transform = logos[key];
    const scaleFactor = opts.surface === 'capture' ? captureScale : 1;
    const containerWidth = opts.surface === 'capture' ? realSize?.width ?? 0 : preview.width;
    const containerHeight = opts.surface === 'capture' ? realSize?.height ?? 0 : preview.height;
    const logoWidth = LOGO_BASE_HEIGHT * transform.scale * LOGO_ASPECT * scaleFactor;
    const logoHeight = LOGO_BASE_HEIGHT * transform.scale * scaleFactor;
    const isActive = key === activeLogo;

    return (
      <View
        key={key}
        collapsable={false}
        {...(opts.surface === 'preview' && isActive ? panResponder.panHandlers : null)}
        style={{
          position: 'absolute',
          width: logoWidth,
          height: logoHeight,
          left: containerWidth / 2 - logoWidth / 2 + transform.offset.x * scaleFactor,
          top: containerHeight / 2 - logoHeight / 2 + transform.offset.y * scaleFactor,
          transform: [{ rotate: `${transform.rotation}deg` }],
          backgroundColor: opts.surface === 'preview' ? 'rgba(255,255,255,0.94)' : '#FFFFFF',
          alignItems: 'center',
          justifyContent: 'center',
          borderRadius: 3,
          borderWidth: opts.surface === 'preview' && isActive ? 2 : 0,
          borderColor: theme.colors.accent,
        }}
      >
        <Logo tone="dark" height={logoHeight * 0.7} />
      </View>
    );
  };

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
            onLoad={() => {
              baseImageLoadedRef.current = true;
              baseImageLoadResolver.current?.();
            }}
          />
          {preview.width > 0 ? (
            <>
              {renderLogoOverlay('wall', { surface: 'capture' })}
              {renderLogoOverlay('plate', { surface: 'capture' })}
            </>
          ) : null}
        </View>
      ) : null}

      <View style={{ paddingHorizontal: theme.spacing.xl }}>
        <Header title="Logo COR" onBack={() => navigation.goBack()} />
      </View>

      <ScrollView contentContainerStyle={{ paddingHorizontal: theme.spacing.xl, paddingBottom: theme.spacing.xl }}>
        <SectionLabel>Marca COR</SectionLabel>
        <Text variant="title" style={{ marginTop: theme.spacing.md }}>
          Coloca el logo
        </Text>
        <Text variant="bodySmall" color="secondary" style={{ marginTop: theme.spacing.xs, marginBottom: theme.spacing.md }}>
          Elige dónde trabajar y arrastra ese logo con un dedo — los controles de abajo afectan solo al que esté
          seleccionado.
        </Text>

        <SegmentedControl options={LOGO_TABS} value={activeLogo} onChange={setActiveLogo} />

        {activeLogo === 'plate' ? (
          <Text
            variant="bodySmall"
            style={{
              marginTop: theme.spacing.md,
              color: autoDetect === 'found' ? theme.colors.accent : theme.colors.textSecondary,
            }}
          >
            {autoDetect === 'detecting'
              ? '● Buscando la placa automáticamente…'
              : autoDetect === 'found'
                ? '● Placa detectada — ajusta si hace falta.'
                : '● No se detectó sola esta vez, colócala a mano.'}
          </Text>
        ) : (
          <Text variant="bodySmall" color="secondary" style={{ marginTop: theme.spacing.md }}>
            ● Esta posición siempre es manual — colócalo donde quieras en el fondo.
          </Text>
        )}

        <View
          onLayout={onPreviewLayout}
          style={[
            styles.preview,
            { marginTop: theme.spacing.md, aspectRatio, borderRadius: theme.radii.lg, backgroundColor: theme.colors.surface, borderColor: theme.colors.border },
          ]}
        >
          <Image source={{ uri: resultImageUri }} resizeMode="cover" style={StyleSheet.absoluteFill} />
          {preview.width > 0 ? (
            <>
              {renderLogoOverlay(activeLogo === 'plate' ? 'wall' : 'plate', { surface: 'preview' })}
              {renderLogoOverlay(activeLogo, { surface: 'preview' })}
            </>
          ) : null}
        </View>

        <View style={{ marginTop: theme.spacing.xl }}>
          <View style={styles.sliderHeader}>
            <Text variant="label" color="secondary" uppercase>
              Tamaño ({LOGO_TABS.find((t) => t.value === activeLogo)?.label})
            </Text>
            <Text variant="bodySmall" color="secondary">
              {logos[activeLogo].scale.toFixed(2)}x
            </Text>
          </View>
          <View style={{ marginTop: theme.spacing.xs }}>
            <Slider
              value={logos[activeLogo].scale}
              min={SCALE_MIN}
              max={SCALE_MAX}
              onChange={(v) => updateLogo(activeLogo, { scale: v })}
            />
          </View>
        </View>

        <View style={{ marginTop: theme.spacing.lg }}>
          <View style={styles.sliderHeader}>
            <Text variant="label" color="secondary" uppercase>
              Rotación
            </Text>
            <Text variant="bodySmall" color="secondary">
              {logos[activeLogo].rotation.toFixed(0)}°
            </Text>
          </View>
          <View style={{ marginTop: theme.spacing.xs }}>
            <Slider
              value={logos[activeLogo].rotation}
              min={-45}
              max={45}
              onChange={(v) => updateLogo(activeLogo, { rotation: v })}
            />
          </View>
        </View>

        <View style={{ marginTop: theme.spacing.xxl }}>
          <Button label={saving ? 'APLICANDO…' : 'GUARDAR LOGOS'} fullWidth onPress={handleSave} disabled={saving || !realSize} />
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
