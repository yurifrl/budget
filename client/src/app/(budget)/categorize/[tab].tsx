import { Redirect, useLocalSearchParams } from 'expo-router';

export default function LegacyRoute() {
  const { tab } = useLocalSearchParams<{ tab: string }>();
  return <Redirect href={(tab === 'transfers' ? '/transfers' : '/categorize') as never} />;
}
