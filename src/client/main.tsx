import React from 'react'
import { createRoot } from 'react-dom/client'
import { ConfigProvider, App as AntApp, theme } from 'antd'
import 'antd/dist/reset.css'
import './styles/tree-table.css'
import App from './App'

const root = createRoot(document.getElementById('root')!)
root.render(
	<React.StrictMode>
		<ConfigProvider
			theme={{
				algorithm: theme.darkAlgorithm,
				token: { colorPrimary: '#1677ff', borderRadius: 8, fontSize: 13 },
			}}
		>
			<AntApp>
				<App />
			</AntApp>
		</ConfigProvider>
	</React.StrictMode>,
)
