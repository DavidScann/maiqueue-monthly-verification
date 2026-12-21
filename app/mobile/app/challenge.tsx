import { useEffect, useState } from 'react';
import { View, Text, Button, ActivityIndicator } from 'react-native';
import { useLocalSearchParams, useRouter, Stack } from 'expo-router';

export default function ChallengeLaunch() {
  const { ticket, verifier } = useLocalSearchParams<{ ticket: string; verifier: string }>();
  const [error, setError] = useState('');
  const [retry, setRetry] = useState(0);
  const [challenge, setChallenge] = useState<{ game: string; song: string; difficulty: string; chartType: string; startsAt: string; endsAt: string } | null>(null);
  const router = useRouter();
  useEffect(() => {
    setError('');
    let mounted = true;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 15000);
    (async () => {
      try {
        const origin = new URL(verifier);
        const local = origin.hostname === '127.0.0.1' || origin.hostname === 'localhost';
        if ((origin.protocol !== 'https:' && !(local && origin.protocol === 'http:')) || origin.origin !== verifier ||
            typeof ticket !== 'string' || ticket.length > 8192) throw new Error('Invalid challenge link');
        const response = await fetch(`${verifier}/challenge/ticket`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ ticket }), signal: controller.signal });
        if (!response.ok) throw new Error('This challenge link expired or could not be verified. Return to Saltqueue and start again.');
        const data = await response.json();
        if (!['maimai', 'chunithm'].includes(data.challenge?.game)) throw new Error('Unknown game');
        setChallenge(data.challenge);
      } catch (failure) { if (mounted) setError(controller.signal.aborted ? 'The verifier did not respond. Check your connection and retry.' : failure instanceof Error ? failure.message : 'Challenge unavailable'); }
      finally { clearTimeout(timer); }
    })();
    return () => { mounted = false; clearTimeout(timer); controller.abort(); };
  }, [ticket, verifier, retry]);
  return <View style={{ flex: 1, backgroundColor: '#f8fafc', padding: 24, gap: 18, justifyContent: 'center' }}>
    <Stack.Screen options={{ title: 'Monthly challenge' }} />
    {error ? <><Text style={{ color: '#b42318' }} accessibilityRole="alert">{error}</Text><Button title="Retry" onPress={() => setRetry(value => value + 1)} /></> : challenge ? <>
      <Text style={{ fontSize: 24, fontWeight: 'bold', color: '#243f5f' }}>{challenge.song}</Text>
      <Text style={{ color: '#243f5f' }}>{challenge.game === 'maimai' ? 'maimai DX NET' : 'CHUNITHM-NET'} · {challenge.difficulty}{challenge.game === 'maimai' ? ` · ${challenge.chartType}` : ''}</Text>
      <Text style={{ color: '#243f5f' }}>Sign in to the game. We automatically find your highest eligible recent play. Only this exact monthly chart counts. Your password and session cookie stay on this device.</Text>
      <Text style={{ color: '#243f5f' }}>Verify with: {verifier}</Text>
      <Button title="Find and verify my best play" onPress={() => router.replace({ pathname: '/plugin/[id]', params: { id: challenge.game, ticket, verifier, challengeSong: challenge.song, challengeDifficulty: challenge.difficulty, challengeType: challenge.chartType, challengeStartsAt: challenge.startsAt, challengeEndsAt: challenge.endsAt } })} />
    </> : <ActivityIndicator />}
  </View>;
}
