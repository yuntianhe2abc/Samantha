import type { Metadata } from 'next';
import './styles.css';

export const metadata: Metadata = {
  title: 'Samantha | Document filing workspace',
  description: 'Review and file incoming documents for your GP practice.',
};

export default function RootLayout({ children }: Readonly<{ children: React.ReactNode }>) {
  return <html lang="en-AU"><body>{children}</body></html>;
}
